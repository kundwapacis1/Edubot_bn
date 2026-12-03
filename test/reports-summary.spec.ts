// Phase 5.4 WP-2 — the organization summary endpoint, GET /api/v1/organizations/:id/reports/summary (plan §6, §9.1).
// Every expected number is hand-calculated from the fixture (comments show the arithmetic). The figures come from the
// accepted WP-1 core; these tests establish the endpoint contract, authorization, isolation, filters and periods.
import { register, school, student, testApp, webContent, wipe, type Account, type TestApp } from './helpers'
import { addDays } from '../src/reports/reports.timezone'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'
const as = (who: Account) => ({ post: (p: string, b?: object) => t.http().post(`${A}${p}`).set(who.auth).send(b ?? {}), patch: (p: string, b: object) => t.http().patch(`${A}${p}`).set(who.auth).send(b), get: (p: string) => t.http().get(`${A}${p}`).set(who.auth), del: (p: string) => t.http().delete(`${A}${p}`).set(who.auth) })
const todayUtc = () => new Date().toISOString().slice(0, 10)
const qs = (o: Record<string, string | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&')
const summaryPath = (org: string, q: Record<string, string | undefined> = {}) => `/organizations/${org}/reports/summary?${qs({ from: todayUtc(), to: todayUtc(), ...q })}`

const UNAVAILABLE_HISTORY = ['lessonCompletionsInPeriod', 'xpInPeriod', 'pastStreaks']

/**
 * Organization "tessa school" (time zone UTC) with classes A (admin tessa), B (teacher tom) and C (tessa; archived at
 * the end), and people:
 *   kid A · twin A+B (one person, two classes) · idle B (no activity) · cee C (archived class) · leaver A (left) ·
 *   promo A (made a teacher, enrollment active) · exstaff A (left, then made a teacher: ended enrollment + staff role) ·
 *   orphan A (membership removed directly: an unclassified enrollment).
 * Assignments: A1 (A), B1 (B), C1 (C). kid hands in A1 and tessa reviews it; twin hands one project in to A and to B
 * (two versions, class ambiguous). Activity today: kid, twin, cee.
 */
async function world() {
  const s = await school(t)
  const tom = await register(t, 'tom', 'teacher')
  await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'tom', role: 'teacher' })
  const classB = (await as(tom).post('/classes', { organizationId: s.org.id, name: 'Class B' })).body
  const classC = (await as(s.teacher).post('/classes', { organizationId: s.org.id, name: 'Class C' })).body
  const kid = await student(t, 'kid', s.cls.joinCode)
  const twin = await student(t, 'twin', s.cls.joinCode)
  await as(twin).post('/classes/join', { code: classB.joinCode })
  const idle = await student(t, 'idle', classB.joinCode)
  const cee = await student(t, 'cee', classC.joinCode)
  const leaver = await student(t, 'leaver', s.cls.joinCode)
  await as(leaver).del(`/classes/${s.cls.id}/enrollment`)
  const promo = await student(t, 'promo', s.cls.joinCode)
  await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'promo', role: 'teacher' })
  const exstaff = await student(t, 'exstaff', s.cls.joinCode)
  await as(exstaff).del(`/classes/${s.cls.id}/enrollment`)
  await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'exstaff', role: 'teacher' })
  const orphan = await student(t, 'orphan', s.cls.joinCode)
  await t.prisma.membership.deleteMany({ where: { organizationId: s.org.id, userId: orphan.id } })

  const asgA = (await as(s.teacher).post('/assignments', { classId: s.cls.id, title: 'A1', projectType: 'programming' })).body
  await as(tom).post('/assignments', { classId: classB.id, title: 'B1', projectType: 'programming' })
  await as(s.teacher).post('/assignments', { classId: classC.id, title: 'C1', projectType: 'programming' })
  const started = (await as(kid).post(`/assignments/${asgA.id}/start`)).body
  const kidSub = (await as(kid).post(`/assignments/${asgA.id}/submissions`, { projectId: started.id })).body
  const p = (await as(twin).post('/projects', { name: 'Twin page', type: 'programming', content: webContent() })).body
  expect((await as(twin).post(`/classes/${s.cls.id}/submissions`, { projectId: p.id })).status).toBe(201)
  expect((await as(twin).post(`/classes/${classB.id}/submissions`, { projectId: p.id })).status).toBe(201)
  expect((await as(s.teacher).post(`/submissions/${kidSub.id}/review`, { feedback: 'Good' })).status).toBe(200)
  await t.prisma.activityDay.createMany({ data: [kid, twin, cee].map((u) => ({ userId: u.id, day: todayUtc() })) })
  expect((await as(s.teacher).patch(`/classes/${classC.id}`, { archived: true })).status).toBe(200)
  return { s, tom, classB, classC, kid, twin, idle, cee, leaver, promo, exstaff, orphan }
}

describe('WP-2 organization summary — hand-calculated figures', () => {
  test('admin, whole organization, archived classes included (default)', async () => {
    const w = await world()
    const r = await as(w.s.teacher).get(summaryPath(w.s.org.id))
    expect(r.status).toBe(200)
    const b = r.body
    expect([b.scope, b.period, b.filters]).toEqual(['organization', { from: todayUtc(), to: todayUtc(), timeZone: 'UTC' }, { classId: null, teacherId: null, archived: 'include' }])
    expect(typeof b.generatedAt).toBe('string')
    // current: kid, twin, idle, cee = 4 (twin once although in A and B); now staff: promo (active) + exstaff (ended) = 2;
    // former: leaver = 1; unclassified: orphan = 1.
    expect(b.learners).toEqual({ current: 4, nowStaff: 2, former: 1, unclassified: 1 })
    // assignment-eligible (a place in a non-archived class): kid, twin, idle = 3; participation denominator: all 4.
    expect(b.populations).toEqual({ currentLearners: 4, assignmentEligibleLearners: 3, participationDenominator: 4 })
    expect(b.classes).toEqual({ total: 3, active: 2, archived: 1 })
    expect(b.teachers).toBe(2) // tessa (A, C) and tom (B); promo and exstaff teach nothing
    expect(b.assignments).toEqual({ created: 3, createdActive: 3, createdArchived: 0 })
    expect(b.handIns).toEqual({ events: 3, classAmbiguous: 2 }) // kid's version (A) + twin's 2 versions (A and B)
    expect(b.reviewedSubmissions).toBe(1)
    // pairs: A1 × {kid, twin} + B1 × {twin, idle} = 4; done: kid·A1 → 1/4. C (archived) is not operational.
    expect(b.completionRate).toEqual({ numerator: 1, denominator: 4, value: 0.25, basis: expect.stringMatching(/non-archived/) })
    expect(b.handInRate).toEqual(b.completionRate)
    // participants: kid, twin, cee (archived class, still in scope) = 3 of 4 current learners.
    expect(b.participation).toEqual({ available: true, participants: 3, rate: { numerator: 3, denominator: 4, value: 0.75, basis: expect.stringMatching(/Distinct current learners/) } })
    expect(b.dataQuality).toEqual({ unclassifiedEnrollments: 1, classAmbiguousHandIns: 2 })
    expect(b.unavailable.map((u: { metric: string }) => u.metric)).toEqual(UNAVAILABLE_HISTORY)
    expect(b.unavailable.every((u: { reason: string }) => u.reason.length > 10)).toBe(true)
    const lim = b.limitations.join(' ')
    for (const re of [/own time zone/, /review fields/, /not tied to a class/, /same \(learner, assignment\) pairs/, /Enrollment history/]) expect(lim).toMatch(re)
    // No identifiers of people anywhere in the summary.
    const text = JSON.stringify(b)
    for (const u of [w.kid, w.twin, w.idle, w.cee, w.leaver, w.promo, w.exstaff, w.orphan, w.tom, w.s.teacher]) expect(text).not.toContain(u.id)
  })

  test('archived=exclude removes archived classes from the scope; participation stays available', async () => {
    const w = await world()
    const b = (await as(w.s.teacher).get(summaryPath(w.s.org.id, { archived: 'exclude' }))).body
    expect(b.filters).toEqual({ classId: null, teacherId: null, archived: 'exclude' })
    expect(b.learners).toEqual({ current: 3, nowStaff: 2, former: 1, unclassified: 1 }) // cee leaves with C
    expect(b.populations).toEqual({ currentLearners: 3, assignmentEligibleLearners: 3, participationDenominator: 3 })
    expect(b.classes).toEqual({ total: 2, active: 2, archived: 0 })
    expect(b.assignments.created).toBe(2) // C1 leaves with C
    expect(b.handIns).toEqual({ events: 3, classAmbiguous: 2 })
    expect(b.completionRate).toMatchObject({ numerator: 1, denominator: 4 }) // unchanged: archived classes never count
    expect(b.participation).toMatchObject({ available: true, participants: 2, rate: { numerator: 2, denominator: 3 } }) // kid, twin of kid, twin, idle
  })

  test('the date range bounds the period figures; population and rates are current state', async () => {
    const w = await world()
    const y = addDays(todayUtc(), -1)
    const b = (await as(w.s.teacher).get(summaryPath(w.s.org.id, { from: addDays(y, -6), to: y }))).body
    expect(b.period).toEqual({ from: addDays(y, -6), to: y, timeZone: 'UTC' })
    expect([b.assignments.created, b.handIns.events, b.reviewedSubmissions]).toEqual([0, 0, 0]) // all happened today
    expect(b.participation).toMatchObject({ available: true, participants: 0, rate: { numerator: 0, denominator: 4, value: 0 } })
    expect(b.learners.current).toBe(4)
    expect(b.completionRate).toMatchObject({ numerator: 1, denominator: 4 })
  })

  test('teacher scope (own classes) and admin teacher/class filters: participation unavailable with its reason', async () => {
    const w = await world()
    const tb = (await as(w.tom).get(summaryPath(w.s.org.id))).body
    expect([tb.scope, tb.filters]).toEqual(['teacher', { classId: null, teacherId: null, archived: 'include' }])
    expect(tb.learners).toEqual({ current: 2, nowStaff: 0, former: 0, unclassified: 0 }) // twin, idle
    expect(tb.populations).toEqual({ currentLearners: 2, assignmentEligibleLearners: 2, participationDenominator: null })
    expect([tb.classes, tb.teachers, tb.assignments.created, tb.reviewedSubmissions]).toEqual([{ total: 1, active: 1, archived: 0 }, 1, 1, 0])
    expect(tb.completionRate).toMatchObject({ numerator: 0, denominator: 2, value: 0 }) // B1 × {twin, idle}
    expect(tb.participation).toEqual({ available: false, participants: null, rate: null, reason: expect.stringMatching(/not tied to a class/) })
    expect(tb.unavailable[0]).toEqual({ metric: 'participation', reason: tb.participation.reason })
    // Admin filters that bind the scope to particular classes.
    const byTeacher = (await as(w.s.teacher).get(summaryPath(w.s.org.id, { teacherId: w.tom.id }))).body
    expect([byTeacher.scope, byTeacher.filters.teacherId, byTeacher.classes.total, byTeacher.learners.current, byTeacher.participation.available]).toEqual(['organization', w.tom.id, 1, 2, false])
    const byClass = (await as(w.s.teacher).get(summaryPath(w.s.org.id, { classId: w.s.cls.id }))).body
    // class A: current kid, twin; now staff promo, exstaff; former leaver; unclassified orphan.
    expect([byClass.filters.classId, byClass.learners, byClass.participation.available]).toEqual([w.s.cls.id, { current: 2, nowStaff: 2, former: 1, unclassified: 1 }, false])
    expect(byClass.completionRate).toMatchObject({ numerator: 1, denominator: 2 }) // A1 × {kid, twin}
  })

  test('an empty organization: zero counts, unavailable rate values (null), never 0 %', async () => {
    const s = await school(t)
    const b = (await as(s.teacher).get(summaryPath(s.org.id))).body
    expect(b.learners).toEqual({ current: 0, nowStaff: 0, former: 0, unclassified: 0 })
    expect(b.classes).toEqual({ total: 1, active: 1, archived: 0 })
    expect(b.populations).toEqual({ currentLearners: 0, assignmentEligibleLearners: 0, participationDenominator: 0 })
    expect([b.completionRate.value, b.handInRate.value, b.participation.rate.value]).toEqual([null, null, null])
    expect([b.completionRate.denominator, b.participation.rate.denominator]).toEqual([0, 0])
    expect(b.dataQuality).toEqual({ unclassifiedEnrollments: 0, classAmbiguousHandIns: 0 })
  })

  test('periods follow the organization time zone (Pacific/Auckland, NZDT +13) at the exact local-day boundaries', async () => {
    const s = await school(t)
    expect((await as(s.teacher).patch(`/organizations/${s.org.id}`, { timeZone: 'Pacific/Auckland' })).status).toBe(200)
    const kid = await student(t, 'kid', s.cls.joinCode)
    // Local 15 March 2026 = [14 March 11:00Z, 15 March 11:00Z).
    const times = ['2026-03-14T10:59:59.999Z', '2026-03-14T11:00:00.000Z', '2026-03-15T10:59:59.999Z', '2026-03-15T11:00:00.000Z']
    for (const [i, at] of times.entries()) {
      const a = (await as(s.teacher).post('/assignments', { classId: s.cls.id, title: `T${i}`, projectType: 'programming' })).body
      await t.prisma.assignment.update({ where: { id: a.id }, data: { createdAt: new Date(at) } })
    }
    await t.prisma.activityDay.createMany({ data: ['2026-03-14', '2026-03-16'].map((day) => ({ userId: kid.id, day })) })
    const day = (await as(s.teacher).get(summaryPath(s.org.id, { from: '2026-03-15', to: '2026-03-15' }))).body
    expect([day.period.timeZone, day.assignments.created]).toEqual(['Pacific/Auckland', 2]) // the two inside
    expect(day.participation).toMatchObject({ participants: 0, rate: { numerator: 0, denominator: 1 } }) // stored days 14th, 16th
    const three = (await as(s.teacher).get(summaryPath(s.org.id, { from: '2026-03-14', to: '2026-03-16' }))).body
    expect([three.assignments.created, three.participation.participants]).toEqual([4, 1]) // all four; kid once
  })
})

describe('WP-2 organization summary — authorization, isolation and validation', () => {
  test('roles: admin 200, teacher own scope, learner 403, other organization 404, unauthenticated 401', async () => {
    const w = await world()
    const org = w.s.org.id
    const other = await school(t, 'otto')
    expect((await as(w.s.teacher).get(summaryPath(org))).status).toBe(200)
    expect((await as(w.tom).get(summaryPath(org))).status).toBe(200)
    expect((await as(w.kid).get(summaryPath(org))).status).toBe(403)
    const leaverR = await as(w.leaver).get(summaryPath(org)) // a former learner: 403 as a student member, 404 if no longer a member
    expect([403, 404]).toContain(leaverR.status)
    expect(leaverR.body.learners).toBeUndefined()
    const foreign = await as(other.teacher).get(summaryPath(org))
    expect([foreign.status, foreign.body.error?.code]).toEqual([404, expect.any(String)])
    expect(JSON.stringify(foreign.body)).not.toMatch(/learners|tessa/)
    expect((await t.http().get(`${A}${summaryPath(org)}`)).status).toBe(401)
    expect((await as(w.s.teacher).get(summaryPath('org_doesnotexist'))).status).toBe(404)
  })

  test('identifier manipulation cannot cross organizations or widen a teacher scope', async () => {
    const w = await world()
    const org = w.s.org.id
    const other = await school(t, 'otto')
    await student(t, 'ottokid', other.cls.joinCode)
    // Another organization's class through our organization: 404. Our class through theirs: 404 (not a member there).
    expect((await as(w.s.teacher).get(summaryPath(org, { classId: other.cls.id }))).status).toBe(404)
    expect((await as(other.teacher).get(summaryPath(org, { classId: w.s.cls.id }))).status).toBe(404)
    // Another organization's teacher as a filter: no classes of ours, so nothing of theirs is read.
    const foreignTeacher = (await as(w.s.teacher).get(summaryPath(org, { teacherId: other.teacher.id }))).body
    expect([foreignTeacher.classes.total, foreignTeacher.learners.current, foreignTeacher.assignments.created]).toEqual([0, 0, 0])
    // A teacher: another teacher's class 404; teacherId refused 400.
    expect((await as(w.tom).get(summaryPath(org, { classId: w.s.cls.id }))).status).toBe(404)
    expect((await as(w.tom).get(summaryPath(org, { teacherId: w.s.teacher.id }))).status).toBe(400)
    // The other organization's own summary never includes ours.
    const theirs = (await as(other.teacher).get(summaryPath(other.org.id))).body
    expect([theirs.learners.current, theirs.classes.total, theirs.teachers]).toEqual([1, 1, 1])
  })

  test('platform oversight (not a member): aggregate scope, the same counts, no identifiers, no teacher filter', async () => {
    const w = await world()
    const pa = await register(t, 'platform', 'teacher')
    await t.prisma.user.update({ where: { id: pa.id }, data: { role: 'platform_admin' } })
    const r = await as(pa).get(summaryPath(w.s.org.id))
    expect(r.status).toBe(200)
    expect(r.body.scope).toBe('aggregate')
    expect([r.body.learners, r.body.teachers, r.body.assignments.created, r.body.reviewedSubmissions]).toEqual([{ current: 4, nowStaff: 2, former: 1, unclassified: 1 }, 2, 3, 1])
    expect(r.body.participation).toMatchObject({ available: true, participants: 3 }) // organization-level aggregate
    const text = JSON.stringify(r.body)
    for (const u of [w.kid, w.twin, w.idle, w.cee, w.leaver, w.promo, w.exstaff, w.orphan, w.tom, w.s.teacher]) expect(text).not.toContain(u.id)
    for (const name of ['kid', 'twin', 'tessa', 'tom', 'promo']) expect(text).not.toMatch(new RegExp(`"${name}"`))
    expect((await as(pa).get(summaryPath(w.s.org.id, { teacherId: w.tom.id }))).status).toBe(400)
  })

  test('validated query: missing, malformed, reversed and over-366-day periods, bad archived value, unknown fields → 400', async () => {
    const s = await school(t)
    const org = s.org.id
    const bad = [
      `/organizations/${org}/reports/summary?to=${todayUtc()}`, // from missing
      summaryPath(org, { from: '2026-13-01', to: '2026-13-02' }),
      summaryPath(org, { from: '2026-02-30', to: '2026-03-01' }),
      summaryPath(org, { from: '2026-03-02', to: '2026-03-01' }),
      summaryPath(org, { from: '2026-01-01', to: '2027-01-02' }), // 367 days
      summaryPath(org, { archived: 'maybe' }),
      summaryPath(org, { bogus: '1' }),
    ]
    for (const p of bad) {
      const r = await as(s.teacher).get(p)
      expect([p, r.status, typeof r.body.error?.message]).toEqual([p, 400, 'string'])
    }
    expect((await as(s.teacher).get(summaryPath(org, { from: '2028-01-01', to: '2028-12-31' }))).status).toBe(200) // 366 days
    // Authorization comes first: a non-member with an invalid period still gets 404, not a validation hint.
    const other = await school(t, 'otto')
    expect((await as(other.teacher).get(summaryPath(org, { from: '2026-03-02', to: '2026-03-01' }))).status).toBe(404)
  })
})
