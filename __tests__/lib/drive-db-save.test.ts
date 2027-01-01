/**
 * Saving db.json when this tab isn't the only writer (lib/drive-db).
 *
 * `openTab()` loads a separate copy of the module, as another tab or device
 * would. They share one fake Drive.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { DriveDB } from '@/lib/drive-db'

type Tab = typeof import('@/lib/drive-db') & { screen: () => DriveDB }

const course = (id: string, extra: object = {}): any => ({ id, title: id, progress_percentage: 0, ...extra })
const ids = (db: DriveDB) => db.courses.map(c => c.id)

let file: DriveDB
let revision: number
let writes: number
/** Runs before a request is answered; may throw, or return a Response. */
let intercept: (method: string, url: string) => Promise<Response | void> | Response | void

function outsideWrite(change: (db: DriveDB) => DriveDB) {
  file = { ...change(structuredClone(file)), updated_at: new Date(Date.now() + ++revision).toISOString() }
}

async function fakeDrive(input: any, init: any = {}): Promise<Response> {
  const url = decodeURIComponent(String(input))
  const method = init.method ?? 'GET'
  const early = await intercept(method, url)
  if (early) return early
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
  if (url.includes('?q=')) {
    return json({ files: [{ id: url.includes('db.json') ? 'file1' : 'folder1', name: 'x' }] })
  }
  if (method === 'PATCH') {
    file = JSON.parse(init.body)
    revision++
    writes++
    return json({ headRevisionId: `r${revision}` })
  }
  if (url.includes('alt=media')) return json(file)
  if (url.includes('fields=headRevisionId')) return json({ headRevisionId: `r${revision}` })
  throw new Error(`unexpected request: ${method} ${url}`)
}

async function openTab(): Promise<Tab> {
  vi.resetModules()
  const mod = await import('@/lib/drive-db')
  let screen = mod.EMPTY_DB
  mod.setDBListener({ changed: db => { screen = db }, flush: () => {} })
  mod.setDBOwner('user1')
  await mod.loadDB('token')
  return { ...mod, screen: () => screen }
}

/** Web Locks as the tabs of one browser share them. */
function shareLocks() {
  const held = new Map<string, Promise<unknown>>()
  const request = async (name: string, options: any, fn?: any): Promise<unknown> => {
    const signal: AbortSignal | undefined = options.signal
    while (held.has(name)) {
      await Promise.race([
        held.get(name),
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
      ])
    }
    const result = (fn ?? options)()
    held.set(name, result.catch(() => {}))
    try { return await result } finally { held.delete(name) }
  }
  const query = async () => ({ held: Array.from(held.keys(), name => ({ name })) })
  vi.stubGlobal('navigator', { locks: { request, query } })
  return { request, close: (name: string) => held.delete(name) }
}

/** What db-context's `mutate` does. The screen follows on the next save. */
function edit(tab: Tab, from: DriveDB, change: (db: DriveDB) => DriveDB): DriveDB {
  const next = change(from)
  tab.queueSave(next)
  return next
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(fakeDrive))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  intercept = () => {}
  revision = 1
  writes = 0
  file = {
    version: 3, updated_at: '2026-01-01T00:00:00.000Z',
    courses: [course('a'), course('b')], lessons: [], tasks: [], assignments: [], notes: [], settings: {},
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('saving next to another writer', () => {
  it('keeps courses the extension imported while the tab was open', async () => {
    const tab = await openTab()
    outsideWrite(db => ({ ...db, courses: [course('imported'), ...db.courses] }))
    edit(tab, tab.screen(), db => ({ ...db, settings: { moodle_connected: true } }))
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['imported', 'a', 'b'])
    expect(file.settings?.moodle_connected).toBe(true)
    expect(ids(tab.screen())).toEqual(['imported', 'a', 'b'])
  })

  it('merges two tabs, and what either deleted stays deleted', async () => {
    const one = await openTab()
    const two = await openTab()
    edit(one, one.screen(), db => ({ ...db, courses: [course('from1'), ...db.courses.filter(c => c.id !== 'a')] }))
    edit(two, two.screen(), db => ({ ...db, courses: [course('from2'), ...db.courses] }))
    await one.flushPendingSave('token')
    await two.flushPendingSave('token')
    expect(ids(file).sort()).toEqual(['b', 'from1', 'from2'])
    edit(one, one.screen(), db => ({ ...db, courses: db.courses.filter(c => c.id !== 'b') }))
    await one.flushPendingSave('token')
    edit(two, two.screen(), db => ({ ...db, settings: { theme: 'dark' } }))
    await two.flushPendingSave('token')
    expect(ids(file).sort()).toEqual(['from1', 'from2'])
  })

  it('lets only one tab at a time check and write', async () => {
    shareLocks()
    const one = await openTab()
    const two = await openTab()
    edit(one, one.screen(), db => ({ ...db, courses: [course('from1'), ...db.courses] }))
    edit(two, two.screen(), db => ({ ...db, courses: [course('from2'), ...db.courses] }))
    await Promise.all([one.flushPendingSave('token'), two.flushPendingSave('token')])
    expect(ids(file).sort()).toEqual(['a', 'b', 'from1', 'from2'])
  })

  it('does not save past a tab that is still busy, and keeps the edits', async () => {
    const locks = shareLocks()
    const tab = await openTab()
    edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    let release = () => {}
    void locks.request('teepo-db', () => new Promise<void>(resolve => { release = resolve }))
    const wait = globalThis.setTimeout
    vi.stubGlobal('setTimeout', (fn: any, ms: number) => wait(fn, ms > 1000 ? 5 : ms))
    await expect(tab.flushPendingSave('token')).rejects.toThrow('TEEPO')
    await expect(tab.loadDB('token')).rejects.toThrow('TEEPO')
    await expect(tab.overwriteDB('token', { folderId: 'folder1', fileId: 'file1' }, tab.EMPTY_DB)).rejects.toThrow('TEEPO')
    expect(writes).toBe(0)
    expect(tab.hasPendingSave()).toBe(true)
    vi.stubGlobal('setTimeout', wait)
    release()
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['x', 'a', 'b'])
  })

  it('keeps edits made while a save is running', async () => {
    const tab = await openTab()
    outsideWrite(db => ({ ...db, courses: [course('imported'), ...db.courses] }))
    const first = edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    intercept = method => {
      if (method !== 'PATCH') return
      intercept = () => {}
      edit(tab, first, db => ({ ...db, courses: [course('y'), ...db.courses.filter(c => c.id !== 'x')] }))
    }
    await tab.flushPendingSave('token')
    expect(ids(tab.screen())).toEqual(['y', 'imported', 'a', 'b'])
    expect(tab.hasPendingSave()).toBe(true)
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['y', 'imported', 'a', 'b'])
  })

  it('does not read the file again when nobody else wrote', async () => {
    const tab = await openTab()
    const read = vi.fn()
    intercept = (_method, url) => { if (url.includes('alt=media')) read() }
    edit(tab, tab.screen(), db => ({ ...db, settings: { theme: 'dark' } }))
    await tab.flushPendingSave('token')
    edit(tab, tab.screen(), db => ({ ...db, settings: { theme: 'light' } }))
    await tab.flushPendingSave('token')
    expect(read).not.toHaveBeenCalled()
    expect(writes).toBe(2)
  })
})

describe('a save that fails', () => {
  it('keeps the edits, through a reload too, and saves them on the next try', async () => {
    const tab = await openTab()
    edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), course('b')] }))
    intercept = method => { if (method === 'PATCH') throw new TypeError('offline') }
    await expect(tab.flushPendingSave('token')).rejects.toThrow('offline')
    expect(tab.hasPendingSave()).toBe(true)
    intercept = () => {}
    const { db } = (await tab.loadDB('token'))!
    expect(ids(db)).toEqual(['x', 'b'])
    expect(ids(tab.screen())).toEqual(['x', 'b'])
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['x', 'b'])
    expect(tab.hasPendingSave()).toBe(false)
  })

  it('does not put a stale copy over a newer edit', async () => {
    const tab = await openTab()
    const first = edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    intercept = method => {
      if (method !== 'PATCH') return
      edit(tab, first, db => ({ ...db, courses: [course('y'), ...db.courses] }))
      throw new TypeError('offline')
    }
    await expect(tab.flushPendingSave('token')).rejects.toThrow()
    intercept = () => {}
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['y', 'x', 'a', 'b'])
  })

  it.each([false, true])('copes with a write that landed although its answer was lost (saved over since: %s)', async savedOver => {
    const tab = await openTab()
    const first = edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      const res = await realFetch(url, init)
      if (init?.method === 'PATCH') throw new TypeError('connection lost')
      return res
    })
    await expect(tab.flushPendingSave('token')).rejects.toThrow()
    vi.stubGlobal('fetch', realFetch)
    expect(ids(file)).toContain('x')
    if (savedOver) outsideWrite(db => ({ ...db, settings: { theme: 'dark' } }))
    edit(tab, first, db => ({ ...db, courses: db.courses.filter(c => c.id !== 'x') }))
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['a', 'b'])
  })
})

describe('leaving with unsaved edits', () => {
  it('hands them to the next load, merged with what changed since', async () => {
    const closing = await openTab()
    edit(closing, closing.screen(), db => ({ ...db, courses: [course('x'), course('b')] }))
    closing.stashPendingEdits()
    outsideWrite(db => ({ ...db, courses: [course('imported'), ...db.courses] }))
    const tab = await openTab()
    expect(ids(tab.screen())).toEqual(['x', 'imported', 'b'])
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['x', 'imported', 'b'])
    expect(Object.keys(localStorage)).toEqual([])
  })

  it('keeps them in the browser until they are saved, whoever took them over', async () => {
    const closing = await openTab()
    edit(closing, closing.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    closing.stashPendingEdits()
    await openTab() // closed again before it could save
    expect(Object.keys(localStorage)).toHaveLength(1)
    const tab = await openTab()
    expect(ids(tab.screen())).toEqual(['x', 'a', 'b'])
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['x', 'a', 'b'])
    expect(Object.keys(localStorage)).toEqual([])
  })

  it('still has them when the tab closes during the upload', async () => {
    const closing = await openTab()
    edit(closing, closing.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    const uploading = new Promise<void>(resolve => {
      intercept = method => {
        if (method !== 'PATCH') return
        resolve()
        return new Promise<void>(() => {}) // cut off
      }
    })
    void closing.flushPendingSave('token')
    await uploading
    expect(closing.hasPendingSave()).toBe(true)
    closing.stashPendingEdits()
    intercept = () => {}
    const tab = await openTab()
    expect(ids(tab.screen())).toEqual(['x', 'a', 'b'])
  })

  it('does not repeat them when that upload did get through', async () => {
    const closing = await openTab()
    edit(closing, closing.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    let stash = ''
    intercept = method => {
      if (method !== 'PATCH') return
      closing.stashPendingEdits()
      stash = Object.values(localStorage)[0] as string
    }
    await closing.flushPendingSave('token')
    intercept = () => {}
    localStorage.setItem('teepo_unsaved_closed', stash) // closed before the answer
    outsideWrite(db => ({ ...db, courses: db.courses.filter(c => c.id !== 'x') }))
    const tab = await openTab()
    expect(ids(tab.screen())).toEqual(['a', 'b'])
    expect(tab.hasPendingSave()).toBe(false)
    expect(Object.keys(localStorage)).toEqual([])
  })

  it.each(['failed', 'still running'])('does not bring back what was deleted after a save without an answer (%s)', async how => {
    const closing = await openTab()
    const first = edit(closing, closing.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    const realFetch = globalThis.fetch
    const landed = new Promise<void>(resolve => {
      vi.stubGlobal('fetch', async (url: any, init: any) => {
        const res = await realFetch(url, init)
        if (init?.method !== 'PATCH') return res
        resolve()
        if (how === 'failed') throw new TypeError('connection lost')
        return new Promise<Response>(() => {})
      })
    })
    const save = closing.flushPendingSave('token').catch(() => {})
    await landed
    if (how === 'failed') await save
    vi.stubGlobal('fetch', realFetch)
    expect(ids(file)).toContain('x')
    edit(closing, first, db => ({ ...db, courses: [course('y'), ...db.courses.filter(c => c.id !== 'x')] }))
    closing.stashPendingEdits()
    const tab = await openTab()
    expect(ids(tab.screen())).toEqual(['y', 'a', 'b'])
  })

  it('leaves the edits of a tab that is still open to that tab', async () => {
    const locks = shareLocks()
    const hidden = await openTab()
    edit(hidden, hidden.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    hidden.stashPendingEdits()
    const other = await openTab()
    expect(ids(other.screen())).toEqual(['a', 'b'])
    expect(Object.keys(localStorage)).toHaveLength(1)
    locks.close(Object.keys(localStorage)[0])
    const later = await openTab()
    expect(ids(later.screen())).toEqual(['x', 'a', 'b'])
  })

  it('leaves nothing behind once the save went through, or after sign-out', async () => {
    const tab = await openTab()
    edit(tab, tab.screen(), db => ({ ...db, courses: [] }))
    tab.stashPendingEdits()
    expect(Object.keys(localStorage)).toHaveLength(1)
    await tab.flushPendingSave('token')
    expect(Object.keys(localStorage)).toEqual([])
    edit(tab, tab.screen(), db => ({ ...db, courses: [course('z')] }))
    tab.stashPendingEdits()
    tab.clearStashedEdits()
    expect(Object.keys(localStorage)).toEqual([])
  })

  it('never saves one user\'s edits for the next', async () => {
    const tab = await openTab()
    edit(tab, tab.screen(), db => ({ ...db, courses: [] }))
    tab.setDBOwner(null)
    expect(tab.hasPendingSave()).toBe(false)
    expect(await tab.flushPendingSave('token')).toBeNull()
    expect(writes).toBe(0)
  })

  it('finishes a save that was running at sign-out without mixing it up', async () => {
    const tab = await openTab()
    outsideWrite(db => ({ ...db, courses: [course('imported'), ...db.courses] }))
    edit(tab, tab.screen(), db => ({ ...db, courses: [course('b')] }))
    intercept = (_method, url) => { if (url.includes('fields=headRevisionId')) tab.setDBOwner(null) }
    await tab.flushPendingSave('token')
    expect(ids(file)).toEqual(['imported', 'b'])
    expect(tab.hasPendingSave()).toBe(false)
  })
})

describe('another user signs in', () => {
  it.each(['queued', 'reading'])('drops a load that was %s', async when => {
    const tab = await openTab()
    edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    let shown = 0
    tab.setDBListener({ changed: () => { shown++ }, flush: () => {} })
    const at = when === 'queued' ? 'fields=headRevisionId' : 'alt=media'
    intercept = (_method, url) => { if (url.includes(at)) tab.setDBOwner('user2') }
    const before = when === 'queued' ? tab.flushPendingSave('token') : null
    const load = tab.loadDB('token')
    await before
    expect(await load).toBeNull()
    expect(shown).toBe(0)
    // Nothing of user1 is left to save for user2 either.
    tab.queueSave(tab.EMPTY_DB)
    expect(tab.hasPendingSave()).toBe(false)
  })

  it('does not report the failure of such a load', async () => {
    const tab = await openTab()
    intercept = () => { tab.setDBOwner('user2'); throw new TypeError('offline') }
    expect(await tab.loadDB('token')).toBeNull()
  })

  it('does not show what a queued reset or restore wrote', async () => {
    const tab = await openTab()
    const backup = { ...tab.EMPTY_DB, courses: [course('old')] }
    intercept = () => { intercept = () => {}; tab.setDBOwner('user2') }
    let shown = 0
    tab.setDBListener({ changed: () => { shown++ }, flush: () => {} })
    const load = tab.loadDB('token')
    await tab.overwriteDB('token', { folderId: 'folder1', fileId: 'file1' }, backup)
    await load
    expect(ids(file)).toEqual(['old'])
    expect(shown).toBe(0)
  })
})

describe('overwriteDB (reset, restore)', () => {
  it('replaces everything, drops unsaved edits, and other tabs follow', async () => {
    const tab = await openTab()
    const other = await openTab()
    edit(tab, tab.screen(), db => ({ ...db, courses: [course('x'), ...db.courses] }))
    await tab.overwriteDB('token', { folderId: 'folder1', fileId: 'file1' }, tab.EMPTY_DB)
    expect(tab.hasPendingSave()).toBe(false)
    expect(ids(tab.screen())).toEqual([])
    edit(other, other.screen(), db => ({ ...db, settings: { theme: 'dark' } }))
    await other.flushPendingSave('token')
    expect(ids(file)).toEqual([])
  })

  it('restoring a backup brings back what was just deleted', async () => {
    const tab = await openTab()
    const { restoreSnapshot } = await import('@/lib/drive-db-backup')
    const backup = structuredClone(file)
    edit(tab, tab.screen(), db => ({ ...db, courses: [] }))
    intercept = (method, url) => {
      if (method === 'POST') return new Response(JSON.stringify({ id: 'x', name: 'x' }))
      if (url.includes('/backup1')) return new Response(JSON.stringify(backup))
    }
    await restoreSnapshot('token', { folderId: 'folder1', fileId: 'file1' }, 'backup1')
    await tab.loadDB('token')
    expect(ids(file)).toEqual(['a', 'b'])
    expect(ids(tab.screen())).toEqual(['a', 'b'])
    expect(tab.hasPendingSave()).toBe(false)
  })
})
