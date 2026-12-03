// Phase 5.4 WP-3 — class comparison, GET /api/v1/organizations/:id/reports/classes (plan §6, §9.1, §9.2).
// Expected values are hand-calculated from reports-fixture.ts.
import { school, student, testApp, wipe, type TestApp } from './helpers'
import { addDays } from '../src/reports/reports.timezone'
import { handInsPerClass } from '../src/reports/reports.rows'
import { A, asUser, platformAdmin, reportPath, reportWorld, todayUtc } from './reports-fixture'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

type Row = { classId: string; name: string; archived: boolean; learners: Record<string, number>; teachers: number; assignments: Record<string, number>; handIns: Record<string, number>; reviewedSubmissions: number; completionRate: { numerator: number; denominator: number; value: number | null; basis: string } | null; handInRate: unknown; participation: null; unavailable: { metric: string; reason: string }[] }

describe('WP-3 class comparison — pure', () => {
  test('hand-ins per class: single-class versions are attributed; multi-class versions are class ambiguous in every class they touch', () => {
    const classesOf = new Map([['p1', new Set(['A'])], ['p2', new Set(['A', 'B'])], ['p3', new Set(['Z'])]])
    const r = handInsPerClass(['p1', 'p2', 'p2', 'p3', 'pUnknown'], classesOf, ['A', 'B'])
    expect(Object.fromEntries(r)).toEqual({ A: { attributed: 1, classAmbiguous: 2 }, B: { attributed: 0, classAmbiguous: 2 } })
  })
})

describe('WP-3 class comparison — hand-calculated rows', () => {
  test('admin: every class, ordered by name, with per-class figures; archived class rates unavailable', async () => {
    const w = await reportWorld(t)
    const r = await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes'))
    expect(r.status).toBe(200)
    expect([r.body.scope, r.body.filters, r.body.nextCursor]).toEqual(['organization', { classId: null, teacherId: null, archived: 'include', status: 'all' }, null])
    const rows = r.body.items as Row[]
    expect(rows.map((x) => x.name)).toEqual(['Class B', 'Class C', 'tessa class'])
    const [b, c, a] = rows
    // A: current kid, twin; now staff promo (open), exstaff (ended); former leaver, mover (transferred out); unclassified orphan.
    expect(a.learners).toEqual({ current: 2, nowStaff: 2, former: 2, unclassified: 1 })
    expect([a.teachers, a.assignments, a.handIns, a.reviewedSubmissions]).toEqual([1, { created: 1, createdActive: 1, createdArchived: 0, active: 1 }, { attributed: 1, classAmbiguous: 2 }, 1])
    // A1 × {kid, twin} = 2 pairs; kid handed in → 1/2.
    expect(a.completionRate).toEqual({ numerator: 1, denominator: 2, value: 0.5, basis: expect.stringMatching(/non-archived/) })
    expect(a.handInRate).toEqual(a.completionRate)
    // B: current twin, idle, mover; B1 × 3 = 3 pairs; mover handed in → 1/3; mover's version attributed, twin's 2 ambiguous.
    expect(b.learners).toEqual({ current: 3, nowStaff: 0, former: 0, unclassified: 0 })
    expect([b.teachers, b.assignments.created, b.handIns, b.reviewedSubmissions, b.completionRate?.numerator, b.completionRate?.denominator]).toEqual([1, 1, { attributed: 1, classAmbiguous: 2 }, 1, 1, 3])
    // C (archived): cee is current by C's enrollment; C1 was created today; no active statistics.
    expect([c.archived, c.learners.current, c.assignments, c.completionRate, c.handInRate]).toEqual([true, 1, { created: 1, createdActive: 1, createdArchived: 0, active: 0 }, null, null])
    expect(c.unavailable.map((u) => u.metric)).toEqual(['completionRate', 'handInRate'])
    for (const row of rows) expect(row.participation).toBeNull()
    expect(r.body.unavailable).toEqual([{ metric: 'participation', reason: expect.stringMatching(/not tied to a class/) }])
    expect(r.body.limitations.join(' ')).toMatch(/Archived class/)
    // No people in class comparison rows.
    const text = JSON.stringify(r.body)
    for (const id of w.allIds) expect(text).not.toContain(id)
  })

  test('the figures match the Phase 3.4 class report where they overlap (current learners, handed-in pairs)', async () => {
    const w = await reportWorld(t)
    const rows = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes'))).body.items as Row[]
    for (const [cls, who] of [[w.classA, w.s.teacher], [w.classB, w.tom]] as const) {
      const report = (await asUser(t, who).get(`/classes/${cls.id}/progress`)).body.items as { assignments: { status: string }[] }[]
      const row = rows.find((x) => x.classId === cls.id)!
      const done = report.reduce((n, l) => n + l.assignments.filter((a) => a.status === 'submitted' || a.status === 'reviewed').length, 0)
      const pairs = report.reduce((n, l) => n + l.assignments.length, 0)
      expect([row.learners.current, row.completionRate?.numerator, row.completionRate?.denominator]).toEqual([report.length, done, pairs])
    }
  })

  test('filters: status, archived=exclude, classId, teacherId; the period bounds created, hand-ins and reviews', async () => {
    const w = await reportWorld(t)
    const names = async (q: Record<string, string>) => ((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', q))).body.items as Row[]).map((x) => x.name)
    expect(await names({ status: 'active' })).toEqual(['Class B', 'tessa class'])
    expect(await names({ status: 'archived' })).toEqual(['Class C'])
    expect(await names({ archived: 'exclude' })).toEqual(['Class B', 'tessa class'])
    expect(await names({ archived: 'exclude', status: 'archived' })).toEqual([])
    expect(await names({ classId: w.classB.id })).toEqual(['Class B'])
    expect(await names({ teacherId: w.tom.id })).toEqual(['Class B'])
    const y = addDays(todayUtc(), -1)
    const past = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', { from: addDays(y, -30), to: y }))).body.items as Row[]
    for (const row of past) expect([row.assignments.created, row.handIns.attributed, row.handIns.classAmbiguous, row.reviewedSubmissions]).toEqual([0, 0, 0, 0])
    expect(past.find((x) => x.name === 'tessa class')!.completionRate?.numerator).toBe(1) // current state, not period-bound
  })

  test('an empty class: zero counts and an unavailable rate value (null, denominator 0), never 0 %', async () => {
    const s = await school(t)
    const r = (await asUser(t, s.teacher).get(reportPath(s.org.id, 'classes'))).body.items as Row[]
    expect(r).toHaveLength(1)
    expect([r[0].learners, r[0].completionRate]).toEqual([{ current: 0, nowStaff: 0, former: 0, unclassified: 0 }, { numerator: 0, denominator: 0, value: null, basis: expect.any(String) }])
  })

  test('pagination: stable name order, every class once, cursors bound to caller and filters, tampering refused', async () => {
    const w = await reportWorld(t)
    for (const n of ['Delta', 'alpha', 'Echo']) await asUser(t, w.s.teacher).post('/classes', { organizationId: w.s.org.id, name: n })
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const r = await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', { limit: '2', cursor }))
      expect(r.status).toBe(200)
      seen.push(...(r.body.items as Row[]).map((x) => x.name))
      cursor = r.body.nextCursor ?? undefined
      pages++
    } while (cursor && pages < 10)
    expect([pages, seen.length, new Set(seen).size]).toEqual([3, 6, 6])
    const first = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', { limit: '2' }))).body.nextCursor as string
    expect((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', { limit: '2', cursor: first, status: 'active' }))).status).toBe(400) // other filters
    expect((await asUser(t, w.tom).get(reportPath(w.s.org.id, 'classes', { cursor: first }))).status).toBe(400) // other caller
    expect((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', { cursor: first.slice(0, -2) + 'xx' }))).status).toBe(400)
    expect((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'classes', { limit: 'lots' }))).status).toBe(400)
  })
})

describe('WP-3 class comparison — authorization and isolation', () => {
  test('teacher: own classes only; platform: aggregate rows without people; learner 403; other organization 404; 401', async () => {
    const w = await reportWorld(t)
    const org = w.s.org.id
    const tb = (await asUser(t, w.tom).get(reportPath(org, 'classes'))).body
    expect([tb.scope, (tb.items as Row[]).map((x) => x.name)]).toEqual(['teacher', ['Class B']])
    expect((await asUser(t, w.tom).get(reportPath(org, 'classes', { classId: w.classA.id }))).status).toBe(404)
    expect((await asUser(t, w.tom).get(reportPath(org, 'classes', { teacherId: w.s.teacher.id }))).status).toBe(400)
    const pa = await platformAdmin(t)
    const pr = await asUser(t, pa).get(reportPath(org, 'classes'))
    expect([pr.status, pr.body.scope, (pr.body.items as Row[]).length]).toEqual([200, 'aggregate', 3])
    for (const id of w.allIds) expect(JSON.stringify(pr.body)).not.toContain(id)
    expect((await asUser(t, w.kid).get(reportPath(org, 'classes'))).status).toBe(403)
    const other = await school(t, 'otto')
    await student(t, 'ottokid', other.cls.joinCode)
    expect((await asUser(t, other.teacher).get(reportPath(org, 'classes'))).status).toBe(404)
    expect((await asUser(t, w.s.teacher).get(reportPath(org, 'classes', { classId: other.cls.id }))).status).toBe(404)
    expect((await t.http().get(`${A}${reportPath(org, 'classes')}`)).status).toBe(401)
    const theirs = (await asUser(t, other.teacher).get(reportPath(other.org.id, 'classes'))).body.items as Row[]
    expect(theirs.map((x) => [x.name, x.learners.current])).toEqual([['otto class', 1]])
  })
})
