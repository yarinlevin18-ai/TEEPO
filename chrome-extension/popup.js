/**
 * TEEPO popup controller.
 *
 * State machine (the `data-state` attribute on each <section>):
 *   anon       → no auth yet
 *   idle       → authed but the content script found nothing on this page
 *   ready      → content script found files; user selects + sends
 *   uploading  → we're streaming files to Drive via the background worker
 *   done       → upload finished
 *   error      → something blew up
 *
 * The background worker owns OAuth + Drive uploads + folder resolution.
 * The popup just orchestrates UI + delegates to bg via chrome.runtime.sendMessage.
 *
 * The content script (Moodle/portal/generic) is responsible for sniffing
 * the page DOM and replying with a list of {filename, sourceUrl, mimeType,
 * kind} candidates when we ping it.
 */

// Production by default. Override via chrome.storage.local for local dev.
// Previously this defaulted to localhost:3000 in 3 different call sites,
// which made the popup's "פתח את המוח" button open a localhost tab
// (broken for most users) and silently target the dev server for imports.
const DEFAULT_TEEPO_BASE = 'https://bgu-study-organizer.vercel.app'

async function getTeepoBase() {
  const { teepoBase } = await chrome.storage.local.get('teepoBase')
  return teepoBase || DEFAULT_TEEPO_BASE
}

const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => Array.from(document.querySelectorAll(sel))

function showState(name) {
  $$('.pop-state').forEach((el) => {
    el.hidden = el.dataset.state !== name
  })
  $('.pop-signout').hidden = name === 'anon' || name === 'error'
}

function setText(bind, value) {
  $$(`[data-bind="${bind}"]`).forEach((el) => { el.textContent = String(value) })
}

function setProgress(uploaded, total) {
  setText('uploaded', uploaded)
  setText('total', total)
  const bar = $('[data-bind="progress"]')
  if (bar) bar.style.width = total ? `${Math.round((uploaded / total) * 100)}%` : '0%'
}

function bg(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      // chrome.runtime.lastError is normal when the bg worker is asleep —
      // it wakes up on first call and replies right after.
      if (chrome.runtime.lastError && !response) {
        resolve({ ok: false, error: chrome.runtime.lastError.message })
        return
      }
      resolve(response || { ok: false, error: 'no response' })
    })
  })
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab
}

/**
 * Ask the content script of the active tab what it sees. Moodle/portal pages
 * get the auto-injected scrapers via the manifest. For every other URL we
 * inject content/generic.js on demand — that requires <all_urls> host
 * permission, which we request the first time the user clicks "סרוק שוב".
 */
async function scanPage() {
  const tab = await activeTab()
  if (!tab?.id) return { source: null, files: [] }

  // First try the message channel — works on pre-matched pages.
  try {
    const reply = await chrome.tabs.sendMessage(tab.id, { type: 'TEEPO_SCAN' })
    if (reply) return reply
  } catch {
    // ignore — no content script on this URL, fall through to injection.
  }

  // Generic injection path. Needs host permission for the active tab's origin.
  const granted = await ensureHostPermission(tab.url)
  if (!granted) {
    return {
      source: null,
      files: [],
      error: 'הרשאה לסרוק את הדף לא ניתנה',
    }
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/generic.js'],
    })
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.__teepoScan || null,
    })
    return result || { source: null, files: [] }
  } catch (e) {
    console.warn('[popup] generic scan failed', e)
    return { source: null, files: [], error: String(e?.message || e) }
  }
}

/**
 * Request optional host permission for the active tab's origin. Chrome
 * caches the grant per origin so we only prompt once per site.
 */
async function ensureHostPermission(url) {
  if (!url || /^chrome:/.test(url) || /^about:/.test(url)) return false
  try {
    const origin = new URL(url).origin + '/*'
    return new Promise((resolve) => {
      chrome.permissions.request({ origins: [origin] }, (granted) => resolve(!!granted))
    })
  } catch {
    return false
  }
}

// ── State renderers ─────────────────────────────────────────────────────

let lastScan = { source: null, files: [] }

function renderReady(scan) {
  lastScan = scan
  setText('count', scan.files.length)
  setText('source', scan.source || '—')
  const list = $('[data-bind="files"]')
  list.innerHTML = ''
  scan.files.forEach((f, i) => {
    const li = document.createElement('li')
    li.innerHTML = `
      <input type="checkbox" data-i="${i}" checked />
      <span class="pop-fname">${escapeHtml(f.filename)}</span>
      <span class="pop-fkind">${escapeHtml(f.kind || guessKindFromName(f.filename))}</span>
    `
    list.appendChild(li)
  })
  // Course picker — if the scraper didn't extract a courseId from the page,
  // load the user's course list and show a dropdown so they can choose.
  hydrateCoursePicker(scan)
  showState('ready')
}

let userCourses = null // populated lazily on first picker render

async function hydrateCoursePicker(scan) {
  const sel = $('[data-bind="course-select"]')
  const hint = $('[data-bind="course-hint"]')
  if (!sel) return
  sel.innerHTML = '<option value="">— בחר קורס —</option>'
  hint.hidden = true

  if (!userCourses) {
    sel.disabled = true
    try {
      userCourses = await fetchCourseList()
    } catch (e) {
      console.warn('[popup] courses fetch failed', e)
      userCourses = []
      hint.textContent = 'לא הצלחנו לטעון את רשימת הקורסים. נסה רענון.'
      hint.hidden = false
    }
    sel.disabled = false
  }

  if (!userCourses?.length) {
    hint.textContent = 'אין קורסים ב-TEEPO. צור קורס באתר ואחר כך חזור.'
    hint.hidden = false
    return
  }

  // Render
  for (const c of userCourses) {
    const opt = document.createElement('option')
    opt.value = c.id
    const sem = c.semester ? `· סמסטר ${c.semester}` : ''
    const year = c.year_of_study ? `· שנה ${c.year_of_study}` : ''
    opt.textContent = `${c.title} ${year} ${sem}`.trim()
    if (!c.provisioned) {
      opt.textContent += ' · ⚠ ללא תיקייה'
      opt.dataset.unprovisioned = '1'
    }
    sel.appendChild(opt)
  }

  // Pre-pick if the scraper extracted a courseId AND it's in the user's DB.
  const fromScanner = scan?.courseId
  if (fromScanner && userCourses.some(c => c.id === fromScanner)) {
    sel.value = fromScanner
  }
}

async function fetchCourseList() {
  const token = await getDriveToken()
  if (!token) return []
  const base = await getTeepoBase()
  const res = await fetch(`${base}/api/drive/courses`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`courses ${res.status}`)
  return res.json()
}

/**
 * Get the Google access token to use for /api/drive/* and /api/courses/import.
 *
 * Backend endpoints read TEEPO/db.json + drive_folder_ids — all created
 * under the WEBSITE'S OAuth client (drive.file scope is per-client). So
 * we ask the background worker to grab the live token from the user's
 * TEEPO website tab instead of using chrome.identity (which is the
 * EXTENSION'S client and would see a different, empty Drive namespace).
 *
 * Returns null if no TEEPO tab is open or the user isn't signed in there.
 * Callers should show a friendly "open TEEPO and sign in" message.
 */
async function getDriveToken() {
  const r = await bg({ type: 'GET_WEB_TOKEN' })
  return r?.ok && r.token ? r.token : null
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c])
}

function guessKindFromName(name) {
  const ext = name.toLowerCase().split('.').pop()
  if (!ext) return 'file'
  if (['pdf'].includes(ext)) return 'pdf'
  if (['ppt', 'pptx'].includes(ext)) return 'pptx'
  if (['doc', 'docx'].includes(ext)) return 'docx'
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'xlsx'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'img'
  if (['mp4', 'mov', 'webm', 'mkv'].includes(ext)) return 'video'
  if (['mp3', 'wav', 'm4a'].includes(ext)) return 'audio'
  if (['zip', 'rar', '7z'].includes(ext)) return 'zip'
  return ext.slice(0, 4)
}

// ── Boot ────────────────────────────────────────────────────────────────

async function boot() {
  const auth = await bg({ type: 'AUTH_STATUS' })
  if (!auth?.authed) {
    showState('anon')
    return
  }
  const scan = await scanPage()
  if (scan.files.length === 0) {
    showState('idle')
    // If the active tab is a Moodle "my courses" homepage, surface the
    // "Discover my courses" CTA on top of the idle state so the user
    // doesn't have to know about it from a menu somewhere.
    void maybeOfferDiscovery()
    return
  }
  renderReady(scan)
}

/** Show the "discover my courses" CTA inside the idle state if the active
 *  tab looks like a Moodle homepage (`/my`, `/dashboard`, root domain). */
async function maybeOfferDiscovery() {
  const tab = await activeTab()
  const url = tab?.url || ''
  const isMoodleHome = /moodle\.(bgu|tau)\.ac\.il\/(moodle\/?(my|\?)?|\?|my|dashboard|$)/i.test(url)
                    || /moodle\.bgu\.ac\.il\/moodle\/(\?|my|dashboard|index\.php)/i.test(url)
  const hint = $('[data-bind="discover-hint"]')
  if (hint) hint.hidden = !isMoodleHome
}

// ── Actions ─────────────────────────────────────────────────────────────

document.addEventListener('click', async (e) => {
  const action = e.target?.closest('[data-action]')?.dataset.action
  if (!action) return

  if (action === 'signin') {
    const r = await bg({ type: 'SIGN_IN' })
    if (r?.ok && r.authed) await boot()
    else showError(r?.error || 'התחברות נכשלה')
    return
  }

  if (action === 'signout') {
    await bg({ type: 'SIGN_OUT' })
    showState('anon')
    return
  }

  if (action === 'scan' || action === 'retry') {
    await boot()
    return
  }

  if (action === 'select-all') {
    const all = $$('.pop-file-list input[type="checkbox"]')
    const someUnchecked = all.some((c) => !c.checked)
    all.forEach((c) => { c.checked = someUnchecked })
    return
  }

  if (action === 'send') {
    await doUpload()
    return
  }

  if (action === 'open-teepo') {
    const base = await getTeepoBase()
    chrome.tabs.create({ url: `${base}/summaries` })
    return
  }

  if (action === 'discover') {
    await doDiscover()
    return
  }
  if (action === 'discover-cancel') {
    discovered = null
    await boot()
    return
  }
  if (action === 'discover-select-all') {
    $$('.pop-checkable-list input[type="checkbox"]').forEach((cb) => { cb.checked = true })
    updateDiscoverSelectionCount()
    return
  }
  if (action === 'discover-select-none') {
    $$('.pop-checkable-list input[type="checkbox"]').forEach((cb) => { cb.checked = false })
    updateDiscoverSelectionCount()
    return
  }
  if (action === 'discover-import') {
    await doImportDiscovered()
    return
  }
})

// ── Discover-my-courses flow ────────────────────────────────────────────

/** Result of the last successful scan, kept here so the import handler
 *  can find it without re-running the content script. */
let discovered = null

async function doDiscover() {
  const tab = await activeTab()
  if (!tab?.id) return
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/discover-courses.js'],
    })
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.__teepoCourses || null,
    })
    if (!result || !Array.isArray(result.courses) || result.courses.length === 0) {
      showError('לא נמצאו קורסים בדף הזה. ודא שאתה ב-Moodle בעמוד "הקורסים שלי".')
      return
    }
    discovered = result
    renderDiscovered(result)
  } catch (e) {
    console.warn('[popup] discover failed', e)
    showError('סריקת הקורסים נכשלה: ' + ((e && e.message) || e))
  }
}

function renderDiscovered(result) {
  setText('discover-count', result.courses.length)
  setText('discover-source', result.source || '—')
  const list = $('[data-bind="discover-list"]')
  list.innerHTML = ''
  result.courses.forEach((c, i) => {
    const li = document.createElement('li')
    li.innerHTML = `
      <input type="checkbox" data-i="${i}" checked />
      <span class="pop-fname">${escapeHtml(c.title)}</span>
      <span class="pop-fkind">${escapeHtml(c.shortname || c.moodle_id || '')}</span>
    `
    list.appendChild(li)
  })
  updateDiscoverSelectionCount()
  showState('discovered')
}

/** Recount checked rows + update the "import N" button label + selected pill. */
function updateDiscoverSelectionCount() {
  const checked = $$('.pop-checkable-list input[type="checkbox"]:checked').length
  setText('discover-selected', checked)
  const countEl = $('[data-bind="discover-import-count"]')
  if (countEl) countEl.textContent = checked > 0 ? `(${checked})` : ''
  const btn = $('[data-bind="discover-import-btn"]')
  if (btn) btn.disabled = checked === 0
}

/** Re-listen on every render — the checkboxes are recreated, so a single
 *  document-level listener avoids leaks. Bound once below in module init. */
function onDiscoverCheckboxChange(e) {
  const target = e.target
  if (target?.matches?.('.pop-checkable-list input[type="checkbox"]')) {
    updateDiscoverSelectionCount()
  }
}
document.addEventListener('change', onDiscoverCheckboxChange)

async function doImportDiscovered() {
  if (!discovered?.courses?.length) return

  // Filter to the user's selection — only checked rows get sent.
  const checkboxes = $$('.pop-checkable-list input[type="checkbox"]')
  const selected = checkboxes
    .map((cb) => ({ keep: cb.checked, i: Number(cb.dataset.i) }))
    .filter((x) => x.keep)
    .map((x) => discovered.courses[x.i])
    .filter(Boolean)
  if (selected.length === 0) return

  showState('uploading')
  setProgress(0, selected.length)

  const token = await getDriveToken()
  if (!token) {
    showError('פתח את האתר של TEEPO ב-tab ותתחבר עם Google, ואז נסה שוב.')
    return
  }
  const base = await getTeepoBase()

  try {
    const res = await fetch(`${base}/api/courses/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ courses: selected }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`)

    setProgress(selected.length, selected.length)
    void tellTeepoTabs(base)
    // Folders are no longer pre-created on import. Auto-classification on
    // import was also removed at user request — courses land raw and the
    // user assigns שנה/סמסטר manually on /summaries, then clicks
    // "צור תיקיות ב-Drive" there.
    const needFolders = typeof data.need_folders === 'number'
      ? data.need_folders
      : (data.added ?? 0)
    const nextStepMsg = needFolders > 0
      ? ` · ${needFolders} מחכים לסיווג ויצירת תיקיות ב-המוח`
      : ''
    setText('done-text',
      `${data.added ?? 0} נוספו · ${data.updated ?? 0} עודכנו · סה"כ ${data.total ?? selected.length}${nextStepMsg}`,
    )
    showState('done')
  } catch (e) {
    console.warn('[popup] import failed', e)
    showError('ייבוא נכשל: ' + ((e && e.message) || e))
  }
}

/** Tell open TEEPO tabs to read the DB again, so the new courses show up. */
async function tellTeepoTabs(base) {
  try {
    const tabs = await chrome.tabs.query({ url: `${new URL(base).origin}/*` })
    await Promise.allSettled(tabs.map((tab) => chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => { window.dispatchEvent(new Event('teepo:db-changed')) },
    })))
  } catch (e) {
    // The import itself worked; the tab picks the courses up on its next save.
    console.warn('[popup] could not tell TEEPO tabs', e)
  }
}

function showError(message) {
  setText('err', message)
  showState('error')
}

async function doUpload() {
  if (!lastScan?.files?.length) return

  // Resolve the courseId — either from the picker, or from the scraper.
  const sel = $('[data-bind="course-select"]')
  const pickedCourse = sel?.value || lastScan?.courseId || null
  const hint = $('[data-bind="course-hint"]')
  if (!pickedCourse) {
    hint.textContent = 'בחר קורס כדי להמשיך'
    hint.hidden = false
    sel?.focus()
    return
  }
  // Check that the picked course actually has a provisioned folder.
  const courseRecord = userCourses?.find(c => c.id === pickedCourse)
  if (courseRecord && !courseRecord.provisioned) {
    hint.textContent = 'התיקייה של הקורס לא נוצרה. פתח את "המוח" באתר ולחץ "סנכרון Drive".'
    hint.hidden = false
    return
  }

  const checked = $$('.pop-file-list input[type="checkbox"]')
    .map((cb) => ({ keep: cb.checked, i: Number(cb.dataset.i) }))
    .filter((x) => x.keep)
    .map((x) => lastScan.files[x.i])
    .filter(Boolean)
  if (checked.length === 0) return

  showState('uploading')
  setProgress(0, checked.length)

  // Map each file's `kind` to a target subfolder. Drive folders are
  // lessons / assignments / notes; sheets, slides, pdf, video all go to
  // `lessons` by default. The user can move them in Drive afterwards.
  const kindToFolder = (kind) => {
    if (kind === 'doc' && /(?:homework|hw|exercise|תרגיל)/i.test('')) return 'assignments'
    return 'lessons'
  }

  let uploaded = 0
  let failed = []
  let firstError = null
  for (const f of checked) {
    try {
      const folder = await bg({
        type: 'RESOLVE_FOLDER',
        courseId: pickedCourse,
        kind: kindToFolder(f.kind),
      })
      if (!folder?.ok) throw new Error(folder?.error || 'folder failed')

      const up = await bg({
        type: 'UPLOAD',
        folderId: folder.folderId,
        sourceUrl: f.sourceUrl,
        filename: f.filename,
        mimeType: f.mimeType,
      })
      if (!up?.ok) throw new Error(up?.error || 'upload failed')
      uploaded++
    } catch (e) {
      const msg = (e && e.message) ? String(e.message) : String(e)
      console.warn('[popup] file failed', f.filename, msg)
      failed.push({ filename: f.filename, error: msg })
      if (!firstError) firstError = msg
    }
    setProgress(uploaded, checked.length)
  }

  // Build a result message that actually tells the user what went wrong.
  // Previously this was just "0 הועלו · 18 נכשלו" with no clue — making
  // failures impossible to diagnose without opening DevTools.
  let summary
  if (failed.length === 0) {
    summary = `${uploaded} קבצים הועלו לתיקיית הקורס ב-Drive`
  } else if (uploaded === 0) {
    summary = `${failed.length} נכשלו · שגיאה: ${firstError}`
  } else {
    summary = `${uploaded} הועלו · ${failed.length} נכשלו · שגיאה: ${firstError}`
  }
  setText('done-text', summary)
  showState('done')
}

boot()
