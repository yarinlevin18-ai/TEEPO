/**
 * Three-way merge for `TEEPO/db.json`.
 *
 * Several writers share the file (other tabs, other devices, the Chrome
 * extension through /api/courses/import), so a save must not replace it with
 * one tab's copy. The merge compares three versions:
 *
 *   base    the file as this tab last read or wrote it
 *   local   base + the edits made in this tab
 *   remote  the file as it is in Drive now
 *
 * The base is what separates "deleted here" from "added there": a row that is
 * in the base and gone from either side was deleted on purpose and stays
 * deleted; a row that is missing from the base is new and is kept.
 *
 * Pure and free of browser code, because the import route uses it too.
 */
import type { DriveDB } from './drive-db'
import type { Lesson } from '@/types'

type Row = Record<string, unknown>

/** What identifies a row in each list. Student courses and announcements are
 *  de-duplicated by these fields elsewhere, so two tabs can add the same one
 *  under different ids. */
const LIST_KEYS: Record<string, string> = {
  courses: 'id',
  lessons: 'id',
  tasks: 'id',
  assignments: 'id',
  notes: 'id',
  event_notes: 'id',
  student_courses: 'course_id',
  announcements: 'url',
}

export function calcCourseProgress(lessons: Lesson[], courseId: string): number {
  const courseLessons = lessons.filter(l => l.course_id === courseId)
  if (courseLessons.length === 0) return 0
  const completed = courseLessons.filter(l => l.is_completed).length
  return Math.round((completed / courseLessons.length) * 100)
}

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

function isRow(v: unknown): v is Row {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isRowList(v: unknown): v is Row[] {
  return Array.isArray(v) && v.every(x => isRow(x) && x.id != null)
}

/** `newer` settles a field that both sides changed. */
function mergeValue(base: unknown, local: unknown, remote: unknown, newer: 'local' | 'remote'): unknown {
  if (same(local, remote) || same(remote, base)) return local
  if (same(local, base)) return remote
  // Nested lists with ids (degrees, assignment steps) merge row by row.
  if (isRowList(local) && isRowList(remote)) {
    return mergeList(isRowList(base) ? base : [], local, remote, 'id')
  }
  return newer === 'local' ? local : remote
}

function mergeFields(base: Row, local: Row, remote: Row): Row {
  const newer =
    typeof local.updated_at === 'string' &&
    typeof remote.updated_at === 'string' &&
    remote.updated_at > local.updated_at
      ? 'remote'
      : 'local'
  const out: Row = {}
  for (const key of Array.from(new Set([...Object.keys(remote), ...Object.keys(local)]))) {
    const value = mergeValue(base[key], local[key], remote[key], newer)
    if (value !== undefined) out[key] = value
  }
  return out
}

function mergeList(base: Row[], local: Row[], remote: Row[], keyField: string): Row[] {
  // A row without its key is identified by its content.
  const keyOf = (row: Row) => String(row[keyField] ?? JSON.stringify(row))
  const byKey = (rows: Row[]) => new Map(rows.map(r => [keyOf(r), r]))
  const inBase = byKey(base)
  const inLocal = byKey(local)
  const inRemote = byKey(remote)

  const out: Row[] = []
  for (const row of local) {
    const key = keyOf(row)
    const theirs = inRemote.get(key)
    if (theirs) out.push(mergeFields(inBase.get(key) ?? {}, row, theirs))
    else if (!inBase.has(key)) out.push(row)
  }

  // Rows added on the other side go in front of the row they precede there,
  // so newest-first lists stay newest-first.
  let anchor = -1
  for (let i = remote.length - 1; i >= 0; i--) {
    const key = keyOf(remote[i])
    if (inLocal.has(key)) {
      const at = out.findIndex(r => keyOf(r) === key)
      if (at >= 0) anchor = at
    } else if (!inBase.has(key)) {
      if (anchor < 0) anchor = out.length
      out.splice(anchor, 0, remote[i])
    }
  }
  return out
}

export function mergeDB(base: DriveDB, local: DriveDB, remote: DriveDB): DriveDB {
  const b = base as unknown as Row
  const l = local as unknown as Row
  const r = remote as unknown as Row
  const out: Row = {}

  for (const key of Array.from(new Set([...Object.keys(r), ...Object.keys(l)]))) {
    const keyField = LIST_KEYS[key]
    if (keyField) {
      // A list that is missing from one side altogether is an older or damaged
      // copy. Only a list that is there and empty means "all deleted".
      if (!Array.isArray(r[key])) out[key] = l[key]
      else if (!Array.isArray(l[key])) out[key] = r[key]
      else {
        const baseRows = Array.isArray(b[key]) ? (b[key] as Row[]) : []
        out[key] = mergeList(baseRows, l[key] as Row[], r[key] as Row[], keyField)
      }
    } else if (isRow(l[key]) && isRow(r[key])) {
      out[key] = mergeFields(isRow(b[key]) ? (b[key] as Row) : {}, l[key] as Row, r[key] as Row)
    } else {
      out[key] = mergeValue(b[key], l[key], r[key], 'local')
    }
  }

  const merged = out as unknown as DriveDB
  merged.version = Math.max(local.version ?? 1, remote.version ?? 1)
  merged.updated_at = local.updated_at

  // Progress is counted from lessons. When both sides changed lessons of one
  // course, neither side's number is right. (Compare the lessons: an added one
  // can leave the number itself unchanged.)
  const counted = (db: DriveDB, courseId: string) =>
    (db.lessons ?? []).filter(l => l.course_id === courseId).map(l => [l.id, !!l.is_completed])
  merged.courses = (merged.courses ?? []).map(c => {
    const was = counted(base, c.id)
    const bothChanged = !same(counted(local, c.id), was) && !same(counted(remote, c.id), was)
    return bothChanged
      ? { ...c, progress_percentage: calcCourseProgress(merged.lessons ?? [], c.id) }
      : c
  })
  return merged
}
