// Phase 5.4 WP-5 — teacher activity, GET /api/v1/organizations/:id/reports/teachers (plan §6, §9.1, T5.4-5).
// Expected values are hand-calculated from reports-fixture.ts: tessa teaches A and C (archived), tom teaches B;
// assignments today: A1, C1 by tessa, B1 by tom; reviews today: kid's (tessa), mover's (tom).
import { school, student, testApp, wipe, type TestApp } from './helpers'
import { addDays } from '../src/reports/reports.timezone'
import { A, asUser, platformAdmin, reportPath, reportWorld, todayUtc } from './reports-fixture'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

describe('WP-5 teacher activity', () => {
  test('admin: totals and one row per teacher, ordered by name (never by activity)', async () => {
    const w = await reportWorld(t)
    const r = await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'teachers'))
    expect(r.status).toBe(200)
    expect([r.body.scope, r.body.totals, r.body.nextCursor]).toEqual(['organization', { teachers: 2, assignmentsCreated: 3, recordedReviews: 2 }, null])
    expect(r.body.items).toEqual([
      { userId: w.s.teacher.id, displayName: 'tessa', username: 'tessa', organizationRole: 'admin', classes: { active: 1, archived: 1 }, assignmentsCreated: 2, recordedReviews: 1 },
      { userId: w.tom.id, displayName: 'tom', username: 'tom', organizationRole: 'teacher', classes: { active: 1, archived: 0 }, assignmentsCreated: 1, recordedReviews: 1 },
    ])
    expect(r.body.limitations.join(' ')).toMatch(/Teacher activity is partial/)
    expect(r.body.limitations.join(' ')).toMatch(/currently assigned/)
    // promo and exstaff are staff members but teach no class: no row (and no invented activity).
    expect(JSON.stringify(r.body)).not.toContain(w.promo.id)
  })

  test('the period: zero activity is reported as 0 for the period, with the totals; the teacher count stays', async () => {
    const w = await reportWorld(t)
    const y = addDays(todayUtc(), -1)
    const r = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'teachers', { from: addDays(y, -6), to: y }))).body
    expect(r.totals).toEqual({ teachers: 2, assignmentsCreated: 0, recordedReviews: 0 })
    expect(r.items.map((x: { assignmentsCreated: number; recordedReviews: number }) => [x.assignmentsCreated, x.recordedReviews])).toEqual([[0, 0], [0, 0]])
    expect(r.period).toEqual({ from: addDays(y, -6), to: y, timeZone: 'UTC' })
  })

  test('an organization with no activity: one teacher (the class creator), zero totals', async () => {
    const s = await school(t)
    const r = (await asUser(t, s.teacher).get(reportPath(s.org.id, 'teachers'))).body
    expect([r.totals, r.items.length]).toEqual([{ teachers: 1, assignmentsCreated: 0, recordedReviews: 0 }, 1])
  })

  test('platform oversight: the three totals only — no rows, no cursor, no names or ids', async () => {
    const w = await reportWorld(t)
    const pa = await platformAdmin(t)
    const r = await asUser(t, pa).get(reportPath(w.s.org.id, 'teachers'))
    expect(r.status).toBe(200)
    expect([r.body.scope, r.body.totals, 'items' in r.body, 'nextCursor' in r.body]).toEqual(['aggregate', { teachers: 2, assignmentsCreated: 3, recordedReviews: 2 }, false, false])
    const text = JSON.stringify(r.body)
    for (const id of w.allIds) expect(text).not.toContain(id)
    expect(text).not.toMatch(/"tessa"|"tom"/)
  })

  test('teachers, learners, other organizations and unauthenticated callers are refused; unknown query fields 400', async () => {
    const w = await reportWorld(t)
    const org = w.s.org.id
    expect((await asUser(t, w.tom).get(reportPath(org, 'teachers'))).status).toBe(403)
    expect((await asUser(t, w.kid).get(reportPath(org, 'teachers'))).status).toBe(403)
    const other = await school(t, 'otto')
    await student(t, 'ottokid', other.cls.joinCode)
    expect((await asUser(t, other.teacher).get(reportPath(org, 'teachers'))).status).toBe(404)
    expect((await t.http().get(`${A}${reportPath(org, 'teachers')}`)).status).toBe(401)
    expect((await asUser(t, w.s.teacher).get(reportPath(org, 'teachers', { classId: w.classA.id }))).status).toBe(400) // period only
    // The other organization's activity never appears in ours, and ours not in theirs.
    expect((await asUser(t, other.teacher).get(reportPath(other.org.id, 'teachers'))).body.totals).toEqual({ teachers: 1, assignmentsCreated: 0, recordedReviews: 0 })
  })

  test('pagination over teachers: every teacher once; foreign cursor refused', async () => {
    const w = await reportWorld(t)
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const r = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'teachers', { limit: '1', cursor }))).body
      seen.push(...r.items.map((x: { displayName: string }) => x.displayName))
      cursor = r.nextCursor ?? undefined
    } while (cursor && seen.length < 10)
    expect(seen).toEqual(['tessa', 'tom'])
    const c1 = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'teachers', { limit: '1' }))).body.nextCursor
    const pa = await platformAdmin(t)
    expect((await asUser(t, pa).get(reportPath(w.s.org.id, 'teachers', { cursor: c1 }))).status).toBe(200) // aggregate ignores paging: totals only
    expect((await asUser(t, w.tom).get(reportPath(w.s.org.id, 'teachers', { cursor: c1 }))).status).toBe(403)
  })
})
