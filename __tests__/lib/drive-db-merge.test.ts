/**
 * Three-way merge of db.json (lib/drive-db-merge).
 *
 * This decides whether an edit, an import or a deletion survives when two
 * writers share the file, so each combination is spelled out.
 */
import { describe, it, expect } from 'vitest'
import { mergeDB } from '@/lib/drive-db-merge'
import { EMPTY_DB } from '@/lib/drive-db'
import type { DriveDB } from '@/lib/drive-db'

const course = (id: string, extra: object = {}): any => ({
  id, user_id: 'u', title: id, source: 'bgu', status: 'active',
  progress_percentage: 0, created_at: '2026-01-01T00:00:00Z', ...extra,
})
const lesson = (id: string, course_id: string, is_completed = false): any => ({
  id, course_id, title: id, order_index: 0, is_completed,
})
const db = (part: Partial<DriveDB>): DriveDB => ({ ...EMPTY_DB, ...part })
const ids = (rows: Array<{ id: string }> | undefined) => (rows ?? []).map(r => r.id)

describe('mergeDB — rows', () => {
  const base = db({ courses: [course('a'), course('b')] })

  it('keeps rows added on either side, newest-first order included', () => {
    const local = db({ courses: [course('mine'), ...base.courses] })
    const remote = db({ courses: [course('new2'), course('new1'), ...base.courses] })
    expect(ids(mergeDB(base, local, remote).courses)).toEqual(['mine', 'new2', 'new1', 'a', 'b'])
  })

  it('appends rows that were added at the end', () => {
    const remote = db({ courses: [...base.courses, course('c'), course('d')] })
    expect(ids(mergeDB(base, base, remote).courses)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('does not bring back a row deleted here', () => {
    const local = db({ courses: [course('a')] })
    const remote = db({ courses: [course('new'), course('a'), course('b', { title: 'renamed' })] })
    expect(ids(mergeDB(base, local, remote).courses)).toEqual(['new', 'a'])
  })

  it('does not bring back a row deleted there, even if it was edited here', () => {
    const local = db({ courses: [course('a'), course('b', { title: 'edited' })] })
    const remote = db({ courses: [course('a')] })
    expect(ids(mergeDB(base, local, remote).courses)).toEqual(['a'])
  })

  it('an emptied list means all deleted, a missing list does not', () => {
    expect(mergeDB(base, base, db({ courses: [] })).courses).toEqual([])
    const damaged = { version: 3, updated_at: 'x' } as unknown as DriveDB
    expect(ids(mergeDB(base, base, damaged).courses)).toEqual(['a', 'b'])
  })

  it('matches catalog courses by course_id and announcements by url', () => {
    const row = (id: string, status: string): any => ({
      id, course_id: '681', course_name: 'x', credits: 3, status, source: 'catalog', updated_at: '2026-01-01',
    })
    const ann = (id: string): any => ({ id, url: 'https://m/1', posted_at: '2026-01-01' })
    const merged = mergeDB(
      db({}),
      db({ student_courses: [row('s1', 'planned')], announcements: [ann('x')] }),
      db({ student_courses: [row('s2', 'planned')], announcements: [ann('y')] }),
    )
    expect(merged.student_courses).toHaveLength(1)
    expect(merged.announcements).toHaveLength(1)
  })
})

describe('mergeDB — fields', () => {
  it('combines edits to different fields of one row', () => {
    const base = db({ courses: [course('a')] })
    const local = db({ courses: [course('a', { title: 'new title' })] })
    const remote = db({ courses: [course('a', { semester: 'א' })] })
    expect(mergeDB(base, local, remote).courses[0]).toMatchObject({ title: 'new title', semester: 'א' })
  })

  it('takes the newer text when both sides changed a note', () => {
    const note = (content: string, updated_at: string): any => ({ id: 'n', course_id: 'a', content, updated_at })
    const base = db({ notes: [note('old', '2026-01-01')] })
    const early = db({ notes: [note('early', '2026-01-02')] })
    const late = db({ notes: [note('late', '2026-01-03')] })
    expect(mergeDB(base, early, late).notes[0].content).toBe('late')
    expect(mergeDB(base, late, early).notes[0].content).toBe('late')
  })

  it('merges settings key by key, cleared keys included', () => {
    const base = db({ settings: { theme: 'dark', display_name: 'A', takes_summer: true } })
    const local = db({ settings: { theme: 'light', display_name: 'A', takes_summer: undefined } })
    const remote = db({ settings: { theme: 'dark', display_name: 'B', takes_summer: true } })
    expect(mergeDB(base, local, remote).settings).toEqual({ theme: 'light', display_name: 'B' })
  })

  it('drops the student profile after a reset elsewhere', () => {
    const base = db({ student_profile: { track_id: 't', start_year: 2024, current_year: 2, updated_at: 'x' } })
    expect(mergeDB(base, base, db({})).student_profile).toBeUndefined()
  })

  it('merges the steps inside an assignment', () => {
    const step = (id: string, is_completed = false) => ({ id, assignment_id: 'x', title: id, order_index: 0, is_completed })
    const assignment = (steps: object[]): any => ({ id: 'x', user_id: 'u', title: 'x', status: 'todo', priority: 'low', assignment_tasks: steps })
    const base = db({ assignments: [assignment([step('1'), step('2')])] })
    const local = db({ assignments: [assignment([step('1', true), step('2')])] })
    const remote = db({ assignments: [assignment([step('1'), step('2', true), step('3')])] })
    expect(mergeDB(base, local, remote).assignments[0].assignment_tasks).toEqual(
      [step('1', true), step('2', true), step('3')],
    )
  })

  it('recounts course progress when both sides completed lessons', () => {
    const base = db({ courses: [course('a')], lessons: [lesson('1', 'a'), lesson('2', 'a')] })
    const local = db({ courses: [course('a', { progress_percentage: 50 })], lessons: [lesson('1', 'a', true), lesson('2', 'a')] })
    const remote = db({ courses: [course('a', { progress_percentage: 50 })], lessons: [lesson('1', 'a'), lesson('2', 'a', true)] })
    expect(mergeDB(base, local, remote).courses[0].progress_percentage).toBe(100)
  })

  it('recounts it too when a lesson was added here and another completed there', () => {
    const lessons = [lesson('1', 'a'), lesson('2', 'a')]
    const base = db({ courses: [course('a')], lessons })
    const local = db({ courses: [course('a')], lessons: [...lessons, lesson('3', 'a')] })
    const remote = db({ courses: [course('a', { progress_percentage: 50 })], lessons: [lesson('1', 'a', true), lesson('2', 'a')] })
    expect(mergeDB(base, local, remote).courses[0].progress_percentage).toBe(33)
  })
})
