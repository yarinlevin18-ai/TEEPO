/** POST /api/courses/import while another import is saving the same courses. */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { POST } from '@/app/api/courses/import/route'

describe('two imports at the same moment', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('add a course once, and keep what the other one saved', async () => {
    let file: any = { version: 3, courses: [] }
    let reads = 0
    vi.stubGlobal('fetch', async (input: any, init: any = {}) => {
      const url = decodeURIComponent(String(input))
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
      if (init.method === 'PATCH') {
        file = JSON.parse(init.body)
        return json({ id: 'file1' })
      }
      if (url.includes('alt=media')) {
        // The other import saves between our two reads, and the user has
        // already classified the course.
        if (++reads === 2) {
          file = { ...file, courses: [{ id: 'theirs', title: 'Algebra', source_url: 'https://moodle/1', semester: 'א' }] }
        }
        return json(file)
      }
      if (url.includes('q=')) return json({ files: [{ id: url.includes('db.json') ? 'file1' : 'folder1', name: 'x' }] })
      throw new Error(`unexpected request: ${url}`)
    })

    const res = await POST(new Request('http://x/api/courses/import', {
      method: 'POST',
      headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
      body: JSON.stringify({
        courses: [
          { title: 'Algebra', url: 'https://moodle/1', moodle_id: '1' },
          { title: 'Logic', url: 'https://moodle/2', moodle_id: '2' },
        ],
      }),
    }) as any)

    expect(await res.json()).toMatchObject({ added: 1, skipped: 1, total: 2 })
    expect(file.courses.map((c: any) => c.title).sort()).toEqual(['Algebra', 'Logic'])
    expect(file.courses.find((c: any) => c.title === 'Algebra')).toMatchObject({ id: 'theirs', semester: 'א', moodle_id: '1' })
  })
})
