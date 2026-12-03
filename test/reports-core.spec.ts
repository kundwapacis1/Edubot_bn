// Phase 5.4 WP-1 — the reporting core: classification (current → now staff → former → unclassified), shared metrics,
// organization time zones (IANA validation, DST-safe local-day periods), scope and authorization, cursor pagination,
// the time-zone settings extension of the Phase 5.2 route and its migration. Expected values are hand-calculated
// from the fixtures (comments show the arithmetic). WP-1 adds no report endpoint, so the service is called directly.
import type { CurrentUser } from '../src/common/auth'
import { ReportsService } from '../src/reports/reports.service'
import { assignmentRates, attributeHandIns, classifyPeople, countPopulation, holdsStaffRole, rate, type EnrollmentFact } from '../src/reports/reports.metrics'
import { addDays, isValidDay, isValidTimeZone, localDateOf, localDayStartUtc, parsePeriod } from '../src/reports/reports.timezone'
import { register, school, student, testApp, webContent, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
let svc: ReportsService
beforeAll(async () => { t = await testApp(); svc = t.app.get(ReportsService) })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'
const as = (who: Account) => ({ post: (p: string, b?: object) => t.http().post(`${A}${p}`).set(who.auth).send(b ?? {}), patch: (p: string, b: object) => t.http().patch(`${A}${p}`).set(who.auth).send(b), get: (p: string) => t.http().get(`${A}${p}`).set(who.auth), del: (p: string) => t.http().delete(`${A}${p}`).set(who.auth), put: (p: string, b: object) => t.http().put(`${A}${p}`).set(who.auth).send(b) })
const me = async (a: Account): Promise<CurrentUser> => ({ id: a.id, role: (await t.prisma.user.findUniqueOrThrow({ where: { id: a.id } })).role, sessionId: 'test' })
const statusOf = (p: Promise<unknown>) => p.then(() => 200, (e: { getStatus?: () => number }) => (e.getStatus ? e.getStatus() : 500))
const todayUtc = () => new Date().toISOString().slice(0, 10)

// ── unit: pure rules ───────────────────────────────────────────────────────────────────────────────────────────────

describe('classification (plan §5, T5.4-1) — pure', () => {
  const f = (userId: string, classId: string, active: boolean, orgRole: EnrollmentFact['orgRole'], accountRole: EnrollmentFact['accountRole'] = 'student'): EnrollmentFact => ({ userId, classId, active, orgRole, accountRole })
  test('each category, the priority order, and distinct people across classes', () => {
    const facts = [
      f('cur', 'A', true, 'student'), f('cur', 'B', true, 'student'), // two classes: one person
      f('moved', 'A', false, 'student'), f('moved', 'B', true, 'student'), // transferred: current, not former
      f('staff', 'A', true, 'teacher'), // promoted (membership)
      f('staffAcct', 'A', true, 'student', 'teacher'), // staff account role
      f('former', 'A', false, 'student'),
      f('staffLeft', 'A', false, 'admin'), // staff with only ended enrollments: now staff (WP-1 remediation, correction 1)
      f('orphan', 'A', true, null), // active, no membership, no staff role: unclassified
      f('mixed', 'A', true, null), f('mixed', 'B', false, 'student'), // not current, not staff, has ended history: former
    ]
    const c = classifyPeople(facts)
    expect(Object.fromEntries(c)).toEqual({ cur: 'current', moved: 'current', staff: 'now_staff', staffAcct: 'now_staff', former: 'former', staffLeft: 'now_staff', orphan: 'unclassified', mixed: 'former' })
    expect(countPopulation(c)).toEqual({ current: 2, nowStaff: 3, former: 2, unclassified: 1 })
    expect([holdsStaffRole('admin', 'student'), holdsStaffRole('student', 'content_author'), holdsStaffRole('student', 'student'), holdsStaffRole(null, 'parent')]).toEqual([true, true, false, false])
  })

  test('now staff (WP-1 remediation, correction 1): an existing enrollment, no longer a learner, a staff role — active or ended', () => {
    const one = (...fs: EnrollmentFact[]) => classifyPeople(fs).get(fs[0].userId)
    // 1. Active enrollment with a staff role (membership, or account) → now staff.
    expect(one(f('p1', 'A', true, 'teacher'))).toBe('now_staff')
    expect(one(f('p1b', 'A', true, 'student', 'content_author'))).toBe('now_staff')
    // 2. Ended enrollment with a staff role (membership, or account) → now staff, not former.
    expect(one(f('p2', 'A', false, 'admin'))).toBe('now_staff')
    expect(one(f('p2b', 'A', false, 'student', 'teacher'))).toBe('now_staff')
    // 3. Active enrollment, no longer a learner, no recognized staff role → unclassified (never staff, never a learner).
    expect(one(f('p3', 'A', true, null))).toBe('unclassified')
    expect(one(f('p3b', 'A', true, null, 'parent'))).toBe('unclassified')
    // 4. A current learner stays current, even with an ended enrollment elsewhere (current is tested first).
    expect(one(f('p4', 'A', true, 'student'), f('p4', 'B', false, 'student'))).toBe('current')
    // 5. A former learner without a staff role → former.
    expect(one(f('p5', 'A', false, 'student'))).toBe('former')
    expect(one(f('p5b', 'A', false, null))).toBe('former')
  })

  test('rates: a zero denominator is unavailable (null), never 0 %; completion and hand-in count the same pairs', () => {
    expect(rate(0, 0)).toEqual({ numerator: 0, denominator: 0, value: null })
    expect(rate(1, 4).value).toBe(0.25)
    const places = [{ userId: 'u1', classId: 'A' }, { userId: 'u2', classId: 'A' }, { userId: 'u2', classId: 'B' }]
    const assignments = [{ id: 'a1', classId: 'A' }, { id: 'b1', classId: 'B' }, { id: 'b2', classId: 'B' }]
    const statuses = new Map([['u1|a1', 'submitted' as const], ['u2|a1', 'in_progress' as const], ['u2|b2', 'reviewed' as const]])
    // pairs: A: u1·a1, u2·a1; B: u2·b1, u2·b2 → 4; done: u1·a1 (submitted), u2·b2 (reviewed) → 2
    const r = assignmentRates(places, assignments, statuses)
    expect(r.completion).toEqual({ numerator: 2, denominator: 4, value: 0.5 })
    expect(r.handIn).toEqual(r.completion)
    expect(assignmentRates([], assignments, statuses).completion.value).toBeNull()
  })

  test('hand-in attribution: a project handed in to more than one class is class ambiguous, never assigned', () => {
    const classesOf = new Map([['p1', new Set(['A'])], ['p2', new Set(['A', 'B'])]])
    const r = attributeHandIns(['p1', 'p1', 'p2', 'pUnknown'], classesOf)
    expect([r.events, r.ambiguous, Object.fromEntries(r.byClass)]).toEqual([4, 2, { A: 2 }])
  })
})

describe('organization time zones (T5.4-3) — pure', () => {
  test('IANA validation', () => {
    expect(['Africa/Kigali', 'Europe/Berlin', 'America/New_York', 'UTC'].map(isValidTimeZone)).toEqual([true, true, true, true])
    expect(['Mars/Phobos', '', 'Europe/Berlin ', 'utc+2', 42, null].map(isValidTimeZone)).toEqual([false, false, false, false, false, false])
    expect([isValidDay('2028-02-29'), isValidDay('2026-02-30'), isValidDay('2026-1-01')]).toEqual([true, false, false])
  })

  test('local-day boundaries across DST changes (23 h and 25 h days)', () => {
    // Berlin, spring forward on 2026-03-29: the day runs 23:00Z (CET) to 22:00Z (CEST) — 23 hours.
    expect(new Date(localDayStartUtc('2026-03-29', 'Europe/Berlin')).toISOString()).toBe('2026-03-28T23:00:00.000Z')
    expect(new Date(localDayStartUtc('2026-03-30', 'Europe/Berlin')).toISOString()).toBe('2026-03-29T22:00:00.000Z')
    // New York, fall back on 2026-11-01: 04:00Z (EDT) to 05:00Z next day (EST) — 25 hours.
    expect(new Date(localDayStartUtc('2026-11-01', 'America/New_York')).toISOString()).toBe('2026-11-01T04:00:00.000Z')
    expect(new Date(localDayStartUtc('2026-11-02', 'America/New_York')).toISOString()).toBe('2026-11-02T05:00:00.000Z')
    // Auckland, fall back on 2026-04-05: +13 then +12.
    expect(new Date(localDayStartUtc('2026-04-05', 'Pacific/Auckland')).toISOString()).toBe('2026-04-04T11:00:00.000Z')
    expect(new Date(localDayStartUtc('2026-04-06', 'Pacific/Auckland')).toISOString()).toBe('2026-04-05T12:00:00.000Z')
    expect(new Date(localDayStartUtc('2026-11-05', 'UTC')).toISOString()).toBe('2026-11-05T00:00:00.000Z')
    // Any zone and day: the start is the first instant of that local day (also where local midnight does not exist).
    for (const tz of ['America/Santiago', 'Asia/Beirut', 'Australia/Lord_Howe', 'Asia/Kathmandu', 'Africa/Kigali']) {
      for (let d = '2026-01-01'; d < '2027-01-01'; d = addDays(d, 7)) {
        const s = localDayStartUtc(d, tz)
        expect([tz, d, localDateOf(s, tz), localDateOf(s - 1, tz)]).toEqual([tz, d, d, addDays(d, -1)])
      }
    }
  })

  test('periods: inclusive local days converted to [start, end); reversed, over 366 days or malformed → 400', () => {
    const p = parsePeriod('2026-03-29', '2026-03-29', 'Europe/Berlin')
    expect([p.startUtc.toISOString(), p.endUtc.toISOString()]).toEqual(['2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z'])
    expect(parsePeriod('2028-01-01', '2028-12-31', 'UTC').endUtc.toISOString()).toBe('2029-01-01T00:00:00.000Z') // 366 days: allowed
    const bad = (fn: () => unknown) => { try { fn(); return 200 } catch (e) { return (e as { getStatus: () => number }).getStatus() } }
    expect([
      bad(() => parsePeriod('2026-03-02', '2026-03-01', 'UTC')),
      bad(() => parsePeriod('2026-01-01', '2027-01-02', 'UTC')), // 367 days
      bad(() => parsePeriod('2026-02-30', '2026-03-01', 'UTC')),
      bad(() => parsePeriod('2026-03-01', '2026-03-01', 'Mars/Phobos')),
    ]).toEqual([400, 400, 400, 400])
  })
})

// ── integration: the service over edubot_test ──────────────────────────────────────────────────────────────────────

/**
 * Organization with classes A (admin), B (teacher Tom) and C (admin; later archived), and people:
 *   kid A · twin A+B · mover A→B (transfer) · leaver A (left) · promo A (made a teacher) · orphan A (membership removed
 *   directly: a data-quality case) · cee C.
 */
async function world() {
  const s = await school(t) // admin "tessa", class A
  const tom = await register(t, 'tom', 'teacher')
  await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'tom', role: 'teacher' })
  const classB = (await as(tom).post('/classes', { organizationId: s.org.id, name: 'Class B' })).body
  const classC = (await as(s.teacher).post('/classes', { organizationId: s.org.id, name: 'Class C' })).body
  const kid = await student(t, 'kid', s.cls.joinCode)
  const twin = await student(t, 'twin', s.cls.joinCode)
  await as(twin).post('/classes/join', { code: classB.joinCode })
  const mover = await student(t, 'mover', s.cls.joinCode)
  await as(s.teacher).post(`/classes/${s.cls.id}/students/${mover.id}/transfer`, { toClassId: classB.id })
  const leaver = await student(t, 'leaver', s.cls.joinCode)
  await as(leaver).del(`/classes/${s.cls.id}/enrollment`)
  const promo = await student(t, 'promo', s.cls.joinCode)
  await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'promo', role: 'teacher' })
  const orphan = await student(t, 'orphan', s.cls.joinCode)
  await t.prisma.membership.deleteMany({ where: { organizationId: s.org.id, userId: orphan.id } })
  const cee = await student(t, 'cee', classC.joinCode)
  return { s, tom, classB, classC, kid, twin, mover, leaver, promo, orphan, cee }
}

describe('scope and authorization (plan §4)', () => {
  test('admins: the organization; teachers: own classes; platform: aggregate; learners 403; outsiders 404; filters cannot widen scope', async () => {
    const w = await world()
    const org = w.s.org.id
    const admin = await svc.resolveScope(await me(w.s.teacher), org)
    expect([admin.kind, admin.classes.map((c) => c.id).sort()]).toEqual(['organization', [w.s.cls.id, w.classB.id, w.classC.id].sort()])
    const teacher = await svc.resolveScope(await me(w.tom), org)
    expect([teacher.kind, teacher.classes.map((c) => c.id)]).toEqual(['teacher', [w.classB.id]])
    expect(await statusOf(svc.resolveScope(await me(w.tom), org, { classId: w.s.cls.id }))).toBe(404) // not his class
    expect(await statusOf(svc.resolveScope(await me(w.tom), org, { teacherId: w.s.teacher.id }))).toBe(400)
    const byTeacher = await svc.resolveScope(await me(w.s.teacher), org, { teacherId: w.tom.id })
    expect(byTeacher.classes.map((c) => c.id)).toEqual([w.classB.id])
    expect(await statusOf(svc.resolveScope(await me(w.kid), org))).toBe(403)
    const other = await school(t, 'otto')
    expect(await statusOf(svc.resolveScope(await me(other.teacher), org))).toBe(404)
    expect(await statusOf(svc.resolveScope(await me(w.s.teacher), org, { classId: other.cls.id }))).toBe(404) // another organization's class
    // Platform admin, not a member: aggregate scope, identifiable data refused, no teacher filter.
    const pa = await register(t, 'platform', 'teacher')
    await t.prisma.user.update({ where: { id: pa.id }, data: { role: 'platform_admin' } })
    const agg = await svc.resolveScope(await me(pa), org)
    expect(agg.kind).toBe('aggregate')
    expect(() => svc.assertIdentifiable(agg)).toThrow(expect.objectContaining({ message: expect.stringMatching(/aggregate reports only/) }))
    expect(() => svc.assertIdentifiable(admin)).not.toThrow()
    expect(await statusOf(svc.resolveScope(await me(pa), org, { teacherId: w.tom.id }))).toBe(400)
  })
})

describe('core metrics (plan §6) — hand-calculated fixtures', () => {
  test('population, teachers, classes, assignments, hand-ins (with class ambiguous), reviews, rates and participation', async () => {
    const w = await world()
    const org = w.s.org.id
    const asgA = (await as(w.s.teacher).post('/assignments', { classId: w.s.cls.id, title: 'A1', projectType: 'programming' })).body
    await as(w.tom).post('/assignments', { classId: w.classB.id, title: 'B1', projectType: 'programming' })
    await as(w.s.teacher).post('/assignments', { classId: w.classC.id, title: 'C1', projectType: 'programming' })
    // kid starts and hands in A1 (attributed to A); twin hands one project in to A and to B (2 versions, ambiguous).
    const started = (await as(w.kid).post(`/assignments/${asgA.id}/start`)).body
    const kidSub = (await as(w.kid).post(`/assignments/${asgA.id}/submissions`, { projectId: started.id })).body
    const p = (await as(w.twin).post('/projects', { name: 'Twin page', type: 'programming', content: webContent() })).body
    expect((await as(w.twin).post(`/classes/${w.s.cls.id}/submissions`, { projectId: p.id })).status).toBe(201)
    expect((await as(w.twin).post(`/classes/${w.classB.id}/submissions`, { projectId: p.id })).status).toBe(201)
    expect((await as(w.s.teacher).post(`/submissions/${kidSub.id}/review`, { feedback: 'Good' })).status).toBe(200)
    // Activity today: kid (A), twin (A and B: one person), cee (C, archived below). mover has none.
    for (const who of [w.kid, w.twin, w.cee]) expect((await as(who).put(`/progress/activity-days/${todayUtc()}`, {})).status).toBeLessThan(300)
    await as(w.s.teacher).patch(`/classes/${w.classC.id}`, { archived: true }) // C becomes history

    const scope = await svc.resolveScope(await me(w.s.teacher), org)
    const m = await svc.coreMetrics(scope, svc.period(scope, todayUtc(), todayUtc()))
    // current: kid, twin, mover, cee (cee's enrollment is in archived C: classified as current, but excluded from
    // active statistics) = 4; now staff: promo = 1; former: leaver = 1; unclassified: orphan = 1.
    expect(m.learners).toEqual({ current: 4, nowStaff: 1, former: 1, unclassified: 1 })
    expect([m.scope, m.period]).toEqual(['organization', { from: todayUtc(), to: todayUtc(), timeZone: 'UTC' }])
    expect(m.classes).toEqual({ active: 2, archived: 1 })
    expect(m.teachers).toBe(2) // tessa (A, C), tom (B); promo teaches nothing
    expect(m.assignments).toEqual({ created: 3, createdActive: 3, createdArchived: 0 })
    // events: kid's version (A only) + twin's two versions (project in A and B → ambiguous) = 3, of which 2 ambiguous
    expect(m.handIns).toEqual({ events: 3, classAmbiguous: 2 })
    expect(m.reviewedSubmissions).toBe(1)
    // pairs over ACTIVE classes: A1 × {kid, twin} + B1 × {twin, mover} = 4; done: kid·A1 = 1 → 0.25 (C excluded, D5.4-8)
    expect(m.completionRate).toMatchObject({ numerator: 1, denominator: 4, value: 0.25 })
    expect(m.handInRate).toEqual(m.completionRate)
    expect(m.completionRate.basis).toMatch(/non-archived classes/)
    // Populations, explicit (correction 3): current {kid, twin, mover, cee} = 4; assignment-eligible (a place in an
    // active class) {kid, twin, mover} = 3; participation denominator = all current learners in scope = 4.
    expect(m.populations).toEqual({ currentLearners: 4, assignmentEligibleLearners: 3, participationDenominator: 4 })
    // Participation (correction 2), archived classes INCLUDED by default: participants {kid, twin, cee} = 3 of 4 (twin
    // counted once although in A and B; cee's class is archived but included; the denominator is not limited to active classes).
    expect(m.participation).toMatchObject({ available: true, participants: 3, rate: { numerator: 3, denominator: 4, value: 0.75 } })
    expect(m.participation.rate?.basis).toMatch(/Distinct current learners/)
    expect(m.limitations.join(' ')).toMatch(/approximate/)
    expect(m.limitations.join(' ')).toMatch(/same \(learner, assignment\) pairs/)

    // Archived classes EXCLUDED explicitly: C and cee leave the population and both sides of participation → {kid, twin} of {kid, twin, mover}.
    const ex = await svc.resolveScope(await me(w.s.teacher), org, { archived: 'exclude' })
    const noArchived = await svc.coreMetrics(ex, svc.period(ex, todayUtc(), todayUtc()))
    expect([noArchived.learners.current, noArchived.classes]).toEqual([3, { active: 2, archived: 0 }])
    expect(noArchived.populations).toEqual({ currentLearners: 3, assignmentEligibleLearners: 3, participationDenominator: 3 })
    expect(noArchived.participation).toMatchObject({ available: true, participants: 2, rate: { numerator: 2, denominator: 3 } })
    expect(noArchived.completionRate).toMatchObject({ numerator: 1, denominator: 4, value: 0.25 }) // approved definition unchanged

    // The date range applies to the numerator only: yesterday nobody was active → 0 of 4 (0 %, available).
    const yesterday = addDays(todayUtc(), -1)
    const before = await svc.coreMetrics(scope, svc.period(scope, yesterday, yesterday))
    expect(before.participation).toMatchObject({ available: true, participants: 0, rate: { numerator: 0, denominator: 4, value: 0 } })

    // Teacher scope (Tom, class B): twin and mover are current; only B's figures; participation unavailable (activity
    // days cannot be attributed to his classes).
    const ts = await svc.resolveScope(await me(w.tom), org)
    const tm = await svc.coreMetrics(ts, svc.period(ts, todayUtc(), todayUtc()))
    expect([tm.scope, tm.learners, tm.teachers, tm.classes]).toEqual(['teacher', { current: 2, nowStaff: 0, former: 0, unclassified: 0 }, 1, { active: 1, archived: 0 }])
    expect(tm.handIns).toEqual({ events: 2, classAmbiguous: 2 }) // twin's two versions: the project is in A and B
    expect(tm.completionRate).toMatchObject({ numerator: 0, denominator: 2, value: 0 })
    expect(tm.participation).toEqual({ available: false, participants: null, rate: null, reason: expect.stringMatching(/not tied to a class/) })
    expect(tm.populations).toEqual({ currentLearners: 2, assignmentEligibleLearners: 2, participationDenominator: null })
    // The same holds for an admin's teacher or class filter: class-bound, so unavailable.
    for (const filters of [{ teacherId: w.tom.id }, { classId: w.s.cls.id }]) {
      const fs = await svc.resolveScope(await me(w.s.teacher), org, filters)
      expect((await svc.coreMetrics(fs, svc.period(fs, todayUtc(), todayUtc()))).participation.available).toBe(false)
    }
  })

  test('an empty population: zero counts, unavailable rates (null, not 0 %)', async () => {
    const s = await school(t)
    const scope = await svc.resolveScope(await me(s.teacher), s.org.id)
    const m = await svc.coreMetrics(scope, svc.period(scope, todayUtc(), todayUtc()))
    expect(m.learners).toEqual({ current: 0, nowStaff: 0, former: 0, unclassified: 0 })
    // Zero participation denominator: available as a figure, but its value is unavailable (null), never 0 %.
    expect(m.participation).toMatchObject({ available: true, participants: 0, rate: { numerator: 0, denominator: 0, value: null } })
    expect(m.populations).toEqual({ currentLearners: 0, assignmentEligibleLearners: 0, participationDenominator: 0 })
    expect([m.completionRate.value, m.handInRate.value]).toEqual([null, null])
    expect(m.handIns).toEqual({ events: 0, classAmbiguous: 0 })
  })

  test('period boundaries follow the organization time zone (Pacific/Auckland, NZDT +13)', async () => {
    const s = await school(t)
    expect((await as(s.teacher).patch(`/organizations/${s.org.id}`, { timeZone: 'Pacific/Auckland' })).status).toBe(200)
    const times = ['2026-03-14T10:59:59.999Z', '2026-03-14T11:00:00.000Z', '2026-03-15T10:59:59.999Z', '2026-03-15T11:00:00.000Z']
    for (const [i, at] of times.entries()) {
      const a = (await as(s.teacher).post('/assignments', { classId: s.cls.id, title: `T${i}`, projectType: 'programming' })).body
      await t.prisma.assignment.update({ where: { id: a.id }, data: { createdAt: new Date(at) } })
    }
    const scope = await svc.resolveScope(await me(s.teacher), s.org.id)
    expect(scope.timeZone).toBe('Pacific/Auckland')
    const m = await svc.coreMetrics(scope, svc.period(scope, '2026-03-15', '2026-03-15')) // local 15 March = [14th 11:00Z, 15th 11:00Z)
    expect(m.assignments.created).toBe(2)
  })
})

describe('cursor pagination foundation (T5.4-4)', () => {
  test('stable order, every class exactly once, cursors bound to the caller and the scope', async () => {
    const w = await world()
    for (const n of ['Delta', 'alpha', 'Echo']) await as(w.s.teacher).post('/classes', { organizationId: w.s.org.id, name: n })
    const admin = await me(w.s.teacher)
    const scope = await svc.resolveScope(admin, w.s.org.id)
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await svc.pageScopeClasses(admin, scope, cursor, 2)
      seen.push(...page.items.map((c) => c.id))
      cursor = page.nextCursor ?? undefined
      pages++
    } while (cursor && pages < 10)
    expect(seen.length).toBe(6)
    expect(new Set(seen).size).toBe(6)
    expect(seen.sort()).toEqual(scope.classes.map((c) => c.id).sort())
    const first = await svc.pageScopeClasses(admin, scope, undefined, 2)
    // Another caller's cursor, another scope's cursor, and a tampered cursor: 400.
    expect(await statusOf(svc.pageScopeClasses(await me(w.tom), await svc.resolveScope(await me(w.tom), w.s.org.id), first.nextCursor!, 2))).toBe(400)
    expect(await statusOf(svc.pageScopeClasses(admin, await svc.resolveScope(admin, w.s.org.id, { archived: 'exclude' }), first.nextCursor!, 2))).toBe(400)
    expect(await statusOf(svc.pageScopeClasses(admin, scope, first.nextCursor!.slice(0, -2) + 'xx', 2))).toBe(400)
    // A teacher's pages never include classes outside the teacher's scope.
    const ts = await svc.resolveScope(await me(w.tom), w.s.org.id)
    expect((await svc.pageScopeClasses(await me(w.tom), ts, undefined, 50)).items.map((c) => c.id)).toEqual([w.classB.id])
  })
})

describe('organization time-zone setting (Phase 5.2 route extension, T5.4-3) and its migration', () => {
  test('admins set a valid IANA zone; invalid values 400; teachers and platform oversight 403; other settings unchanged', async () => {
    const s = await school(t)
    const tom = await register(t, 'tom', 'teacher')
    await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'tom', role: 'teacher' })
    const pa = await register(t, 'platform', 'teacher')
    await t.prisma.user.update({ where: { id: pa.id }, data: { role: 'platform_admin' } })
    expect((await as(s.teacher).get(`/organizations/${s.org.id}`)).body.timeZone).toBe('UTC') // default
    const ok = await as(s.teacher).patch(`/organizations/${s.org.id}`, { timeZone: 'Africa/Kigali' })
    expect([ok.status, ok.body.timeZone, ok.body.name]).toEqual([200, 'Africa/Kigali', s.org.name])
    for (const bad of ['Mars/Phobos', '', 'Africa/Kigali; DROP TABLE']) {
      const r = await as(s.teacher).patch(`/organizations/${s.org.id}`, { timeZone: bad })
      expect([bad, r.status]).toEqual([bad, 400])
    }
    expect((await as(tom).patch(`/organizations/${s.org.id}`, { timeZone: 'UTC' })).status).toBe(403)
    expect((await as(pa).patch(`/organizations/${s.org.id}`, { timeZone: 'UTC' })).status).toBe(403)
    expect((await t.prisma.organization.findUniqueOrThrow({ where: { id: s.org.id } })).timeZone).toBe('Africa/Kigali')
    // Existing behaviour: renaming still works and leaves the time zone alone; the list shows it.
    const renamed = await as(s.teacher).patch(`/organizations/${s.org.id}`, { name: 'Renamed school' })
    expect([renamed.status, renamed.body.name, renamed.body.timeZone]).toEqual([200, 'Renamed school', 'Africa/Kigali'])
    expect((await as(s.teacher).get('/organizations')).body[0].organization).toMatchObject({ name: 'Renamed school', timeZone: 'Africa/Kigali' })
    expect((await as(s.teacher).patch(`/organizations/${s.org.id}`, { timeZone: 'UTC', bogus: 1 })).status).toBe(400) // unknown fields still refused
  })

  test('the migration: an additive NOT NULL column with default UTC', async () => {
    const cols = await t.prisma.$queryRaw<{ column_name: string; is_nullable: string; column_default: string; character_maximum_length: number }[]>`
      SELECT column_name, is_nullable, column_default, character_maximum_length FROM information_schema.columns WHERE table_name = 'Organization' AND column_name = 'timeZone'`
    expect(cols).toHaveLength(1)
    expect([cols[0].is_nullable, cols[0].column_default, Number(cols[0].character_maximum_length)]).toEqual(['NO', "'UTC'::character varying", 64])
  })
})
