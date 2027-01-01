/**
 * Drive DB — Per-user database stored in the user's own Google Drive.
 *
 * Uses the `drive.file` OAuth scope (app-created files only), so TEEPO can
 * only see files it creates. All user data lives in a single JSON blob inside
 * a `TEEPO/` folder in the user's Drive — no shared backend database.
 *
 * Layout:
 *   TEEPO/
 *     db.json        ← single source of truth (courses, lessons, tasks, ...)
 *
 * The whole DB is small enough to round-trip as one JSON file. If it grows
 * huge later, we can shard per-course.
 *
 * Other tabs, other devices and the Chrome extension write the same file, so
 * every save merges with what is in Drive (see lib/drive-db-merge.ts).
 */
import type {
  Course,
  Lesson,
  StudyTask,
  Assignment,
  CourseNote,
  EventNote,
  UserSettings,
  StudentProfile,
  StudentCourse,
  Announcement,
} from '@/types'
import { mergeDB } from './drive-db-merge'

// Re-export for backward compat — existing callers import these from
// `lib/drive-db`. The canonical home is now `types/index.ts`.
export type { StudentProfile, StudentCourse } from '@/types'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_NAME = 'TEEPO'
const DB_FILE_NAME = 'db.json'

/**
 * Drive DB schema version. Bump when we change the shape in a way that
 * needs a migration. `migrateDB()` knows how to upgrade older versions.
 *
 * v1 — initial release.
 * v2 — TEEPO v2.1 fields landed (Grade.source/component/updated_at,
 *      Course.lecturer_email/syllabus_url/teaching_assistants/course_links/
 *      portal_metadata, UserSettings.university/theme). All optional, so
 *      v1 data is structurally valid v2 — the migration just bumps the marker.
 * v3 — Assignment gained is_group_work/collaborators/drive_folder_url/
 *      grade_weight; Course gained course_average/meeting_location/
 *      lecturer_office_hours; DriveDB gained the optional event_notes array
 *      (dashboard day-board notes). All optional/additive — the migration
 *      just bumps the marker (and seeds event_notes to []).
 */
export const CURRENT_DB_VERSION = 3

/** How long to wait after the last edit before persisting to Drive. */
export const SAVE_DEBOUNCE_MS = 30_000

/** Saves wait for each other, so none of their requests may hang forever. */
const DB_REQUEST_MS = 60_000

/** How many save ids db.json remembers. */
const MAX_RECENT_SAVES = 100

// ── Student catalog (credits tracking) ────────────────────────────
// `StudentProfile` and `StudentCourse` live in `types/index.ts` now (v2.1).
// They're re-exported above so existing callers that import them from
// `lib/drive-db` keep working. New code should import from `@/types`.
//
// These live in the per-user Drive DB. The backend was supposed to host
// them in Supabase, but the FK to bgu_tracks (which is empty) made saves
// fail with 500. Keeping this in Drive aligns with "Supabase is auth-only"
// and makes the feature work offline too.

export interface DriveDB {
  version: number
  updated_at: string
  courses: Course[]
  lessons: Lesson[]
  tasks: StudyTask[]
  assignments: Assignment[]
  notes: CourseNote[]
  settings?: UserSettings
  /** Student academic profile (track + year). Optional — missing = not onboarded. */
  student_profile?: StudentProfile
  /** Courses the student has taken / is taking / plans to take, for credits tracking. */
  student_courses?: StudentCourse[]
  /** Recent Moodle forum announcements, pulled by useAutoSync.
   *  Capped to the most-recent 50 across all courses (older are pruned
   *  when newer arrive) — keeps db.json size bounded. Sorted by
   *  posted_at descending. Optional → undefined treated as []. */
  announcements?: Announcement[]
  /** Day-board notes (v3). Optional → undefined treated as []. */
  event_notes?: EventNote[]
  /** Ids of the latest saves, newest last. A tab that never got the answer to
   *  a save finds out here whether it went through. */
  recent_saves?: string[]
}

export const EMPTY_DB: DriveDB = {
  version: CURRENT_DB_VERSION,
  updated_at: new Date(0).toISOString(),
  courses: [],
  lessons: [],
  tasks: [],
  assignments: [],
  notes: [],
  settings: {},
  student_courses: [],
  announcements: [],
  event_notes: [],
}

// ── Migrations ────────────────────────────────────────────────

/**
 * Upgrade an older DriveDB to the current shape. Idempotent — calling on a
 * current-version DB returns the same DB (just spread, no mutation).
 *
 * Returning a NEW object (even when no fields change) lets callers compare
 * by reference to know whether to persist the migrated version.
 */
export function migrateDB(db: DriveDB): DriveDB {
  let next = db
  if ((next.version ?? 1) < 2) {
    next = migrateV1ToV2(next)
  }
  if (next.version < 3) {
    next = migrateV2ToV3(next)
  }
  // Future migrations: if (next.version < 4) next = migrateV3ToV4(next)
  return next
}

/**
 * v2 → v3.
 *
 * v3 only added optional Assignment fields (is_group_work, collaborators,
 * drive_folder_url, grade_weight), optional Course fields (course_average,
 * meeting_location, lecturer_office_hours), and the optional DriveDB
 * event_notes array, so no existing data is reshaped — just mark the DB as
 * v3 and seed event_notes.
 */
function migrateV2ToV3(db: DriveDB): DriveDB {
  return { ...db, version: 3, event_notes: db.event_notes ?? [] }
}

/**
 * v1 → v2.
 *
 * v2 only added optional fields, so no existing data is reshaped. The job is
 * just to mark the DB as v2 so future code paths can rely on the version.
 */
function migrateV1ToV2(db: DriveDB): DriveDB {
  return { ...db, version: 2 }
}

// ── Drive REST helpers ────────────────────────────────────────

export class DriveScopeError extends Error {
  reason: 'scope_missing' | 'api_disabled' | 'token_invalid' | 'unknown'
  googleMessage?: string
  constructor(
    reason: 'scope_missing' | 'api_disabled' | 'token_invalid' | 'unknown',
    googleMessage?: string,
  ) {
    const hebrew =
      reason === 'api_disabled'
        ? 'Google Drive API לא מופעל בפרויקט Cloud המחובר. יש להפעיל אותו ב-Google Cloud Console.'
        : reason === 'token_invalid'
        ? 'ההתחברות ל-Google פגה. לחץ "התחבר מחדש ל-Google".'
        : reason === 'scope_missing'
        ? 'הרשאת drive.file לא ניתנה. לחץ "התחבר מחדש ל-Google" ואשר את ההרשאות בעת ההתחברות.'
        : 'הגישה ל-Google Drive נחסמה. לחץ "התחבר מחדש ל-Google".'
    super(hebrew)
    this.name = 'DriveScopeError'
    this.reason = reason
    this.googleMessage = googleMessage
  }
}

/** Classify a Google 401/403 body into something actionable. */
function classify403(status: number, body: string): DriveScopeError {
  const lower = body.toLowerCase()
  if (status === 401) {
    return new DriveScopeError('token_invalid', body)
  }
  if (/drive.*api.*(not|hasn).*(been )?used|drive api has not been enabled|accessnotconfigured/i.test(body)) {
    return new DriveScopeError('api_disabled', body)
  }
  if (/insufficient.*scope|access_token_scope_insufficient|insufficientpermissions|scope/i.test(lower)) {
    return new DriveScopeError('scope_missing', body)
  }
  return new DriveScopeError('unknown', body)
}

export const DRIVE_API_INTERNAL = DRIVE_API
export const DRIVE_UPLOAD_INTERNAL = DRIVE_UPLOAD

export async function driveFetch(
  token: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  })
  if (res.status === 401 || res.status === 403) {
    let body = ''
    try { body = await res.clone().text() } catch {}
    // Log the exact Google response so we can diagnose (scope vs API-disabled vs other)
    if (typeof console !== 'undefined') {
      console.error('[drive-db] Google returned', res.status, 'for', url, '\nbody:', body)
    }
    throw classify403(res.status, body)
  }
  return res
}

/**
 * Probe the current access token at Google's tokeninfo endpoint so we can see
 * exactly which scopes were granted. Useful for diagnosing 403s without
 * needing a real Drive call.
 */
export async function probeTokenScopes(token: string): Promise<{
  scopes: string[]
  hasDriveFile: boolean
  hasCalendar: boolean
  expiresIn: number | null
  error?: string
}> {
  try {
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`,
    )
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      return { scopes: [], hasDriveFile: false, hasCalendar: false, expiresIn: null, error: data?.error_description || data?.error || `tokeninfo ${res.status}` }
    }
    const scopes: string[] = typeof data.scope === 'string' ? data.scope.split(' ') : []
    return {
      scopes,
      hasDriveFile: scopes.includes('https://www.googleapis.com/auth/drive.file'),
      hasCalendar:  scopes.includes('https://www.googleapis.com/auth/calendar.readonly')
                 || scopes.includes('https://www.googleapis.com/auth/calendar'),
      expiresIn: data.expires_in ? Number(data.expires_in) : null,
    }
  } catch (e: any) {
    return { scopes: [], hasDriveFile: false, hasCalendar: false, expiresIn: null, error: e?.message || 'probe failed' }
  }
}

/** Find a file/folder by exact name within an optional parent. Returns the first match. */
export async function findByName(
  token: string,
  name: string,
  mimeType?: string,
  parentId?: string,
): Promise<{ id: string; name: string } | null> {
  const q: string[] = [`name = '${name.replace(/'/g, "\\'")}'`, 'trashed = false']
  if (mimeType) q.push(`mimeType = '${mimeType}'`)
  if (parentId) q.push(`'${parentId}' in parents`)

  const url = `${DRIVE_API}/files?q=${encodeURIComponent(q.join(' and '))}&fields=files(id,name)&spaces=drive`
  const res = await driveFetch(token, url, { signal: AbortSignal.timeout(DB_REQUEST_MS) })
  if (!res.ok) throw new Error(`Drive search failed: ${res.status}`)
  const data = await res.json()
  return data.files?.[0] ?? null
}

/** Get or create the TEEPO/ folder in the user's Drive root. Returns folder id. */
export async function getOrCreateTEEPOFolder(token: string): Promise<string> {
  const existing = await findByName(token, FOLDER_NAME, 'application/vnd.google-apps.folder')
  if (existing) return existing.id

  const res = await driveFetch(token, `${DRIVE_API}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
    signal: AbortSignal.timeout(DB_REQUEST_MS),
  })
  if (!res.ok) throw new Error(`Failed to create TEEPO folder: ${res.status}`)
  const data = await res.json()
  return data.id
}

/** Get the db.json fileId inside the TEEPO folder, or null if not yet created. */
async function findDBFile(token: string, folderId: string): Promise<string | null> {
  const file = await findByName(token, DB_FILE_NAME, 'application/json', folderId)
  return file?.id ?? null
}

/** Create db.json with an initial empty DB. Returns its id and revision. */
async function createDBFile(
  token: string,
  folderId: string,
  db: DriveDB,
): Promise<{ fileId: string; revision: string | null }> {
  // Use multipart upload: metadata + content in one request
  const boundary = 'smartdesk-' + Math.random().toString(36).slice(2)
  const metadata = {
    name: DB_FILE_NAME,
    mimeType: 'application/json',
    parents: [folderId],
  }
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `${JSON.stringify(db)}\r\n` +
    `--${boundary}--`

  const res = await driveFetch(token, `${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,headRevisionId`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
    signal: AbortSignal.timeout(DB_REQUEST_MS),
  })
  if (!res.ok) throw new Error(`Failed to create db.json: ${res.status}`)
  const data = await res.json()
  return { fileId: data.id, revision: data.headRevisionId ?? null }
}

/**
 * The id of the newest content revision of db.json.
 *
 * Drive API v3 has no ETag or If-Match, so a write can't be made conditional.
 * Comparing this id right before a write is the closest it offers. (`version`
 * also moves when only metadata changes.)
 */
async function readRevision(token: string, fileId: string): Promise<string | null> {
  const res = await driveFetch(token, `${DRIVE_API}/files/${fileId}?fields=headRevisionId`, {
    signal: AbortSignal.timeout(DB_REQUEST_MS),
  })
  if (!res.ok) throw new Error(`Failed to check db.json: ${res.status}`)
  const data = await res.json()
  return data.headRevisionId ?? null
}

/** Overwrite db.json contents. Returns the revision this write created. */
async function updateDBFile(
  token: string,
  fileId: string,
  db: DriveDB,
): Promise<string | null> {
  const res = await driveFetch(
    token,
    `${DRIVE_UPLOAD}/files/${fileId}?uploadType=media&fields=headRevisionId`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(db),
      signal: AbortSignal.timeout(DB_REQUEST_MS),
    },
  )
  if (!res.ok) throw new Error(`Failed to update db.json: ${res.status}`)
  const data = await res.json().catch(() => ({}))
  return data.headRevisionId ?? null
}

/** Read db.json as it is. Lists that are missing from the file stay missing. */
async function readDBFile(token: string, fileId: string): Promise<DriveDB> {
  const res = await driveFetch(
    token,
    `${DRIVE_API}/files/${fileId}?alt=media`,
    { signal: AbortSignal.timeout(DB_REQUEST_MS) },
  )
  if (!res.ok) throw new Error(`Failed to read db.json: ${res.status}`)
  const data = await res.json()
  return { version: CURRENT_DB_VERSION, ...data }
}

// ── Public API ────────────────────────────────────────────────

export interface DriveDBHandle {
  folderId: string
  fileId: string
}

// The state below is module-level, not React state: Drive writes are global
// per user, and a save has to survive the provider unmounting.
//
// At any moment the screen shows `pending ?? synced.db`, and `pending` was
// derived from `synced.db`. Every step that changes one of them does so
// without an await in between, so the merge always has the right base.

/** db.json as this tab last read or wrote it: the base for the next merge. */
let synced: { handle: DriveDBHandle; revision: string | null; db: DriveDB } | null = null
/** The whole DB with this tab's unsaved edits, or null when all is saved. */
let pending: DriveDB | null = null
/** A write without an answer. Drive may have applied it all the same. */
interface OpenWrite {
  from: DriveDB
  written: DriveDB
  saveId: string
}
/** Edits taken by a running save that Drive hasn't confirmed yet. */
let unconfirmed: { db: DriveDB; saveId: string; written?: DriveDB } | null = null
/** The last write that failed. */
let failedWrite: OpenWrite | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
let owner: string | null = null
/** Goes up when the owner changes, so late answers for the old one are dropped. */
let session = 0

interface DBListener {
  /** The DB the screen should show has changed (load, or a merge on save). */
  changed: (db: DriveDB) => void
  /** Time to save: get a token and call `flushPendingSave`. */
  flush: () => void
}
let listener: DBListener | null = null

export function setDBListener(next: DBListener): void {
  listener = next
}

/**
 * Say whose DB this is. Another user, or null, drops everything held here.
 * Returns whether the owner changed.
 */
export function setDBOwner(userId: string | null): boolean {
  if (userId === owner) return false
  owner = userId
  session++
  synced = null
  pending = null
  unconfirmed = null
  failedWrite = null
  clearSaveTimer()
  return true
}

export function isDBOwner(userId: string): boolean {
  return userId === owner
}

function clearSaveTimer(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
}

// ── One reader or writer at a time ────────────────────────────

const LOCK_NAME = 'teepo-db'
/**
 * How long to wait for another tab. A tab gives up at its first request that
 * hangs, so the wait is longer than one request can take. A tab that holds on
 * even longer must not leave this one waiting without a word.
 */
const LOCK_WAIT_MS = DB_REQUEST_MS + 30_000
let queue: Promise<unknown> = Promise.resolve()

/**
 * Run `fn` alone: after earlier calls in this tab, and (Web Locks) while no
 * other tab of this browser is between its check and its write.
 *
 * Never runs `fn` without the lock: the other tab's write could still be on its
 * way, and one of the two would overwrite the other. Giving up throws, which
 * leaves unsaved edits pending for the next try.
 */
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (!locks) return fn()
    const gaveUp = new AbortController()
    const timer = setTimeout(() => gaveUp.abort(), LOCK_WAIT_MS)
    try {
      return await locks.request(LOCK_NAME, { signal: gaveUp.signal }, () => {
        clearTimeout(timer)
        return fn()
      })
    } catch (e) {
      if (gaveUp.signal.aborted) {
        throw new Error('לשונית אחרת של TEEPO עדיין שומרת. נסה שוב בעוד רגע, או סגור אותה.')
      }
      throw e
    } finally {
      clearTimeout(timer)
    }
  }
  const result = queue.then(run)
  queue = result.catch(() => {})
  return result
}

/**
 * Move edits from `base`, which they were made on, onto `remote`. `onto` is the
 * state to add them to, when that is no longer just `remote`.
 */
function rebase(
  base: DriveDB, local: DriveDB, remote: DriveDB, open: OpenWrite | null | undefined, onto = remote,
): DriveDB {
  if (open && remote.recent_saves?.includes(open.saveId)) {
    // The write got through and only the answer was lost. Others may have
    // saved on top of it since.
    local = mergeDB(open.from, local, open.written)
    base = open.written
  }
  return mergeDB(base, local, onto)
}

/**
 * Initialise the Drive DB: ensures the folder + db.json exist, and returns
 * both the current contents and a handle to update them. Unsaved edits, from
 * this tab or left behind by a closed one, are carried over onto what was
 * loaded, and stay pending.
 *
 * If the loaded DB is older than `CURRENT_DB_VERSION`, it runs the migrations
 * and persists the upgrade back to Drive (one extra write at first load).
 *
 * Returns `null` if the owner changed since the call: the token, and so the
 * file, are the previous user's, and nothing of them may reach the next one.
 */
export async function loadDB(
  token: string,
): Promise<{ db: DriveDB; handle: DriveDBHandle; migrated: boolean } | null> {
  // Before waiting for our turn, because the owner can change meanwhile.
  const startedIn = session
  const load = exclusive(async () => {
    if (session !== startedIn) return null
    const folderId = await getOrCreateTEEPOFolder(token)
    let fileId = await findDBFile(token, folderId)
    let revision: string | null
    let remote: DriveDB
    let migrated = false

    if (!fileId) {
      remote = { ...EMPTY_DB, updated_at: new Date().toISOString() }
      ;({ fileId, revision } = await createDBFile(token, folderId, remote))
    } else {
      // Revision first: if the file changes in between, the next save sees an
      // old revision and reads again.
      revision = await readRevision(token, fileId)
      const raw = await readDBFile(token, fileId)
      const upgraded = migrateDB(raw)
      if ((upgraded.version ?? 1) !== (raw.version ?? 1)) {
        // Schema bumped — persist so future loads skip the migration.
        revision = await updateDBFile(token, fileId, upgraded)
        migrated = true
      }
      remote = upgraded
    }
    const db: DriveDB = { ...EMPTY_DB, ...remote }

    const handle = { folderId, fileId }
    const openTabs = await heldLocks()
    if (session !== startedIn) return null

    if (pending) {
      // A new file (the old one was deleted) holds none of what we knew, which
      // must not read as "all deleted".
      const base = synced && synced.handle.fileId === fileId ? synced.db : EMPTY_DB
      pending = rebase(base, pending, remote, failedWrite)
    }
    const stashed = takeStashedEdits(fileId, openTabs)
    for (const left of stashed) {
      if (left.saveId && remote.recent_saves?.includes(left.saveId)) continue
      const open = left.open && {
        from: migrateDB(left.open.from), written: migrateDB(left.open.written), saveId: left.open.saveId,
      }
      pending = rebase(migrateDB(left.base), migrateDB(left.db), remote, open, pending ?? db)
    }
    synced = { handle, revision, db }
    // They are ours now, and still not in Drive.
    if (stashed.length) stashPendingEdits()
    failedWrite = null
    listener?.changed(pending ?? db)
    return { db: pending ?? db, handle, migrated }
  })
  try {
    return await load
  } catch (e) {
    // The next user must not see the previous one's error either.
    if (session !== startedIn) return null
    throw e
  }
}

/**
 * Replace db.json whatever is in it, and drop this tab's unsaved edits. Only
 * for "reset my account" and "restore a backup", where that is the point.
 */
export async function overwriteDB(
  token: string,
  handle: DriveDBHandle,
  db: DriveDB,
): Promise<DriveDB> {
  const startedIn = session
  return exclusive(async () => {
    const next = migrateDB({ ...EMPTY_DB, ...db, updated_at: new Date().toISOString() })
    const revision = await updateDBFile(token, handle.fileId, next)
    if (session !== startedIn) return next
    clearSaveTimer()
    synced = { handle, revision, db: next }
    pending = null
    failedWrite = null
    dropStashedEdits()
    listener?.changed(next)
    return next
  })
}

// ── Debounced save ────────────────────────────────────────────

/**
 * Keep `db` as the state to save, and save it 30 seconds after the last edit.
 * Rapid edits collapse into one Drive write. Does nothing before a load.
 */
export function queueSave(db: DriveDB): void {
  if (!synced) return
  pending = db
  scheduleFlush(SAVE_DEBOUNCE_MS)
}

/** (Re)start the timer for the pending save. Also used to retry a failed one. */
export function scheduleFlush(delayMs: number): void {
  clearSaveTimer()
  if (pending) saveTimer = setTimeout(() => listener?.flush(), delayMs)
}

/**
 * Save the pending edits right now. Returns the saved DB, or `null` if there
 * was nothing to save. On failure the edits stay pending and the error is
 * thrown.
 *
 * Call this in critical paths where the 30-second wait isn't acceptable:
 *   - tab hidden or closed
 *   - sign-out
 *   - explicit "save now" UI
 */
export async function flushPendingSave(
  token: string,
): Promise<DriveDB | null> {
  clearSaveTimer()
  const startedIn = session
  return exclusive(async () => {
    if (session !== startedIn || !pending || !synced) return null
    const saveId = newId('save')
    const { handle, revision, db: base } = synced
    // Edits made from here on go into a new `pending`, derived from `sent`.
    const sent = pending
    pending = null
    unconfirmed = { db: sent, saveId }
    let written: DriveDB | null = null
    try {
      let next = sent
      const current = await readRevision(token, handle.fileId)
      if (!current || current !== revision) {
        const remote = migrateDB(await readDBFile(token, handle.fileId))
        next = rebase(base, sent, remote, failedWrite)
      }
      written = {
        ...next,
        updated_at: new Date().toISOString(),
        recent_saves: [...(next.recent_saves ?? []), saveId].slice(-MAX_RECENT_SAVES),
      }
      if (session === startedIn) unconfirmed = { db: sent, saveId, written }
      const newRevision = await updateDBFile(token, handle.fileId, written)

      if (session === startedIn) {
        if (pending) pending = mergeDB(sent, pending, written)
        else dropStashedEdits()
        synced = { handle, revision: newRevision, db: written }
        failedWrite = null
        listener?.changed(pending ?? written)
      }
      return written
    } catch (e) {
      if (session === startedIn) {
        pending = pending ?? sent
        if (written) failedWrite = { from: sent, written, saveId }
      }
      throw e
    } finally {
      if (session === startedIn) unconfirmed = null
    }
  })
}

/** True while there are edits that Drive hasn't confirmed. */
export function hasPendingSave(): boolean {
  return pending !== null || unconfirmed !== null
}

// ── Edits left behind by a closing tab ────────────────────────
//
// A save takes a few requests, and a closing tab gets no time for them. So the
// edits are kept in localStorage, with their base, and the next load in this
// browser merges them in.

const STASH_PREFIX = 'teepo_unsaved_'
const stashKey = STASH_PREFIX + Math.random().toString(36).slice(2)
let stashLocked = false

interface Stash {
  base: DriveDB
  db: DriveDB
  /** The save that was sending exactly these edits, if one was. */
  saveId?: string
  /** A write from before the latest edits that got no answer. */
  open?: OpenWrite | null
}

export function stashPendingEdits(): void {
  if (!synced) return
  const stash: Stash & { fileId: string } = { fileId: synced.handle.fileId, base: synced.db, db: synced.db }
  if (pending) {
    stash.db = pending
    stash.open = unconfirmed?.written
      ? { from: unconfirmed.db, written: unconfirmed.written, saveId: unconfirmed.saveId }
      : failedWrite
  } else if (unconfirmed) {
    stash.db = unconfirmed.db
    stash.saveId = unconfirmed.saveId
    stash.open = failedWrite
  } else return
  lockStash()
  try {
    localStorage.setItem(stashKey, JSON.stringify(stash))
  } catch {
    // Storage full: the edits matter more than how the last write ended.
    try {
      localStorage.setItem(stashKey, JSON.stringify({ ...stash, open: null }))
    } catch {
      // Blocked. The save on its way is all that is left.
    }
  }
}

/**
 * A tab that is only hidden still saves its edits itself. It holds this lock for
 * as long as it is open, so that no other tab takes them over.
 */
function lockStash(): void {
  if (stashLocked || typeof navigator === 'undefined' || !navigator.locks) return
  stashLocked = true
  navigator.locks.request(stashKey, () => new Promise(() => {})).catch(() => { stashLocked = false })
}

async function heldLocks(): Promise<Set<string | undefined>> {
  try {
    const { held = [] } = await navigator.locks.query()
    return new Set(held.map(lock => lock.name))
  } catch {
    return new Set() // no Web Locks here
  }
}

function dropStashedEdits(): void {
  try { localStorage.removeItem(stashKey) } catch {}
}

/** Take what other, closed tabs left for this file. */
function takeStashedEdits(fileId: string, openTabs: Set<string | undefined>): Stash[] {
  const found: Stash[] = []
  try {
    for (const key of Object.keys(localStorage)) {
      // Our own is still in `pending`.
      if (!key.startsWith(STASH_PREFIX) || key === stashKey || openTabs.has(key)) continue
      const left = JSON.parse(localStorage.getItem(key) || 'null')
      if (left?.fileId !== fileId) continue
      localStorage.removeItem(key)
      if (left.base && left.db) found.push(left)
    }
  } catch {}
  return found
}

/** Sign-out: leave nobody's data in this browser. */
export function clearStashedEdits(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(STASH_PREFIX)) localStorage.removeItem(key)
    }
  } catch {}
}

/** Generate a stable-ish id for new records. */
export function newId(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}
