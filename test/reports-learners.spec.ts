// Phase 5.4 WP-4 — learner reports, GET /api/v1/organizations/:id/reports/learners and …/learners/:userId (plan §6,
// §9.1, T5.4-6). Expected values are hand-calculated from reports-fixture.ts.
import { school, student, testApp, wipe, type TestApp } from './helpers'
import { addDays } from '../src/reports/reports.timezone'
import { matchesLearnerStatus } from '../src/reports/reports.rows'
import { A, asUser, platformAdmin, reportPath, reportWorld, todayUtc } from './reports-fixture'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

type LRow = { userId: string; displayName: string; classification: string; classes: { classId: string; name: string; archived: boolean; leftAt: string | null }[]; assignments: { eligible: number; handedIn: number }; handInsInPeriod: number; handInsClassAmbiguous: number; progress: null | { lessonsCompleted: number; xp: number } }
const names = (items: LRow[]) => items.map((r) => r.displayName)

test('status filter (pure): "all" includes unclassified; staff means now staff', () => {
  expect(['current', 'now_staff', 'former', 'unclassified'].map((c) => [matchesLearnerStatus('all', c as never), matchesLearnerStatus('staff', c as never)])).toEqual([[true, false], [true, true], [true, false], [true, false]])
})

describe('WP-4 learner list', () => {
  test('admin: every person in scope once, classified by the shared rule, ordered by name, with current progress totals', async () => {
    const w = await reportWorld(t)
    const r = await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners'))
    expect(r.status).toBe(200)
    const items = r.body.items as LRow[]
    expect(names(items)).toEqual(['cee', 'exstaff', 'idle', 'kid', 'leaver', 'mover', 'orphan', 'promo', 'twin'])
    const by = Object.fromEntries(items.map((x) => [x.displayName, x]))
    expect(Object.fromEntries(items.map((x) => [x.displayName, x.classification]))).toEqual({ cee: 'current', exstaff: 'now_staff', idle: 'current', kid: 'current', leaver: 'former', mover: 'current', orphan: 'unclassified', promo: 'now_staff', twin: 'current' })
    // mover: transferred A→B — current (not former), with both places; twin: two classes, one row.
    expect(by.mover.classes.map((c) => [c.name, c.leftAt === null])).toEqual([['tessa class', false], ['Class B', true]])
    expect(by.twin.classes.map((c) => c.name)).toEqual(['tessa class', 'Class B'])
    expect(by.cee.classes.map((c) => [c.name, c.archived])).toEqual([['Class C', true]])
    // Eligible pairs (active classes): kid A1; twin A1 + B1; mover B1; cee none (archived class).
    expect([by.kid.assignments, by.twin.assignments, by.mover.assignments, by.cee.assignments]).toEqual([{ eligible: 1, handedIn: 1 }, { eligible: 2, handedIn: 0 }, { eligible: 1, handedIn: 1 }, { eligible: 0, handedIn: 0 }])
    expect([by.kid.handInsInPeriod, by.twin.handInsInPeriod, by.mover.handInsInPeriod, by.idle.handInsInPeriod]).toEqual([1, 2, 1, 0])
    // Organization scope: twin's project went to A and B, both in scope, so nothing is class ambiguous here.
    expect(items.every((x) => x.handInsClassAmbiguous === 0)).toBe(true)
    expect(by.kid.progress).toMatchObject({ lessonsCompleted: 1, xp: 35 })
    expect(by.idle.progress).toMatchObject({ lessonsCompleted: 0, xp: 0 })
    // R3 (one grouped activity-day statement): kid was active today → streak 1, last active today; idle never → 0, none.
    expect([by.kid.progress, by.idle.progress]).toMatchObject([{ streak: 1, lastActiveDay: todayUtc() }, { streak: 0, lastActiveDay: null }])
    expect(r.body.unavailable.map((u: { metric: string }) => u.metric)).toEqual(['lessonCompletionsInPeriod', 'xpInPeriod', 'pastStreaks'])
    expect(r.body.limitations.join(' ')).toMatch(/current totals/)
  })

  test('status filters and archived=exclude', async () => {
    const w = await reportWorld(t)
    const list = async (q: Record<string, string>) => names((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners', q))).body.items)
    expect(await list({ status: 'current' })).toEqual(['cee', 'idle', 'kid', 'mover', 'twin'])
    expect(await list({ status: 'staff' })).toEqual(['exstaff', 'promo'])
    expect(await list({ status: 'former' })).toEqual(['leaver'])
    expect(await list({ status: 'current', archived: 'exclude' })).toEqual(['idle', 'kid', 'mover', 'twin'])
    expect(await list({ classId: w.classB.id })).toEqual(['idle', 'mover', 'twin'])
    expect((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners', { status: 'unclassified' }))).status).toBe(400)
  })

  test('pagination: every person exactly once across pages; cursors bound to caller and filters', async () => {
    const w = await reportWorld(t)
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const r = await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners', { limit: '4', cursor }))
      seen.push(...names(r.body.items))
      cursor = r.body.nextCursor ?? undefined
      pages++
    } while (cursor && pages < 10)
    expect([pages, seen]).toEqual([3, ['cee', 'exstaff', 'idle', 'kid', 'leaver', 'mover', 'orphan', 'promo', 'twin']])
    const first = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners', { limit: '4' }))).body.nextCursor as string
    expect((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners', { cursor: first, status: 'current' }))).status).toBe(400)
    expect((await asUser(t, w.tom).get(reportPath(w.s.org.id, 'learners', { cursor: first }))).status).toBe(400)
  })

  test('teacher scope (T5.4-6): own classes only, classified by those enrollments, no whole-learner totals', async () => {
    const w = await reportWorld(t)
    const r = (await asUser(t, w.tom).get(reportPath(w.s.org.id, 'learners'))).body
    const items = r.items as LRow[]
    expect([r.scope, names(items)]).toEqual(['teacher', ['idle', 'mover', 'twin']])
    const twin = items.find((x) => x.displayName === 'twin')!
    expect(twin.classes.map((c) => c.name)).toEqual(['Class B']) // class A is not tom's: not shown
    expect(twin.assignments).toEqual({ eligible: 1, handedIn: 0 }) // B1 only
    // R1 (T5.4-2, T5.4-6): twin's project was handed in to A (not tom's) and B. Either version may be the hand-in to A,
    // so neither is counted as a hand-in in tom's scope: both are class ambiguous. mover's B1 hand-in stays attributed.
    expect([twin.handInsInPeriod, twin.handInsClassAmbiguous]).toEqual([0, 2])
    const mover = items.find((x) => x.displayName === 'mover')!
    expect([mover.handInsInPeriod, mover.handInsClassAmbiguous]).toEqual([1, 0])
    // The same rule for an admin narrowed to class B.
    const adminB = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'learners', { classId: w.classB.id }))).body.items as LRow[]
    expect(adminB.filter((x) => x.displayName === 'twin').map((x) => [x.handInsInPeriod, x.handInsClassAmbiguous])).toEqual([[0, 2]])
    for (const x of items) expect(x.progress).toBeNull()
    expect(r.unavailable[0]).toEqual({ metric: 'progress', reason: expect.stringMatching(/teacher scope/) })
    expect((await asUser(t, w.tom).get(reportPath(w.s.org.id, 'learners', { classId: w.classA.id }))).status).toBe(404)
    expect(JSON.stringify(r)).not.toContain(w.kid.id)
  })
})

describe('WP-4 learner detail', () => {
  test('admin: classification, class history, assignments, hand-in history (attributed or class ambiguous), current progress', async () => {
    const w = await reportWorld(t)
    const m = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, `learners/${w.mover.id}`))).body
    expect(m.learner).toEqual({ userId: w.mover.id, displayName: 'mover', username: 'mover', classification: 'current' })
    expect(m.classes.map((c: { name: string; leftAt: string | null }) => [c.name, c.leftAt === null])).toEqual([['tessa class', false], ['Class B', true]])
    expect(m.assignments.map((a: { title: string; status: string }) => [a.title, a.status])).toEqual([['B1', 'reviewed']])
    expect(m.handIns).toEqual([{ at: expect.any(String), projectName: expect.any(String), classId: w.classB.id, className: 'Class B', classAmbiguous: false, assignmentTitle: 'B1' }])
    expect(m.submissions.map((s: { className: string; status: string; reviewedAt: string | null }) => [s.className, s.status, !!s.reviewedAt])).toEqual([['Class B', 'reviewed', true]])
    expect(m.progress).toMatchObject({ lessonsCompleted: 0, xp: 0 })
    const twin = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, `learners/${w.twin.id}`))).body
    expect(twin.handIns.map((h: { classId: string | null; classAmbiguous: boolean }) => [h.classId, h.classAmbiguous])).toEqual([[null, true], [null, true]])
    // Former, now staff and unclassified people are reported as what they are.
    for (const [who, c] of [[w.leaver, 'former'], [w.exstaff, 'now_staff'], [w.promo, 'now_staff'], [w.orphan, 'unclassified']] as const) {
      expect((await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, `learners/${who.id}`))).body.learner.classification).toBe(c)
    }
    // The period bounds the hand-in history; the current submissions stay.
    const y = addDays(todayUtc(), -1)
    const past = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, `learners/${w.mover.id}`, { from: y, to: y }))).body
    expect([past.handIns, past.submissions.length]).toEqual([[], 1])
  })

  test('teacher: only learners of own classes (404 otherwise), only own-class history, no progress totals', async () => {
    const w = await reportWorld(t)
    expect((await asUser(t, w.tom).get(reportPath(w.s.org.id, `learners/${w.kid.id}`))).status).toBe(404)
    expect((await asUser(t, w.tom).get(reportPath(w.s.org.id, `learners/${w.leaver.id}`))).status).toBe(404)
    const twin = (await asUser(t, w.tom).get(reportPath(w.s.org.id, `learners/${w.twin.id}`))).body
    expect([twin.scope, twin.classes.map((c: { name: string }) => c.name), twin.progress]).toEqual(['teacher', ['Class B'], null])
    expect(twin.submissions.map((s: { className: string }) => s.className)).toEqual(['Class B'])
    expect(twin.assignments.map((a: { title: string }) => a.title)).toEqual(['B1'])
    expect(JSON.stringify(twin)).not.toMatch(/tessa class/)
  })

  test('authorization: platform oversight 403 (list and detail), learner 403, other organization 404, unknown learner 404, 401', async () => {
    const w = await reportWorld(t)
    const org = w.s.org.id
    const pa = await platformAdmin(t)
    expect((await asUser(t, pa).get(reportPath(org, 'learners'))).status).toBe(403)
    expect((await asUser(t, pa).get(reportPath(org, `learners/${w.kid.id}`))).status).toBe(403)
    expect((await asUser(t, w.kid).get(reportPath(org, 'learners'))).status).toBe(403)
    expect((await asUser(t, w.kid).get(reportPath(org, `learners/${w.kid.id}`))).status).toBe(403)
    const other = await school(t, 'otto')
    const ottokid = await student(t, 'ottokid', other.cls.joinCode)
    expect((await asUser(t, other.teacher).get(reportPath(org, 'learners'))).status).toBe(404)
    expect((await asUser(t, other.teacher).get(reportPath(org, `learners/${w.kid.id}`))).status).toBe(404)
    expect((await asUser(t, w.s.teacher).get(reportPath(org, `learners/${ottokid.id}`))).status).toBe(404) // not in our scope
    expect((await asUser(t, w.s.teacher).get(reportPath(org, 'learners/usr_unknown'))).status).toBe(404)
    expect((await asUser(t, w.s.teacher).get(`/organizations/${org}/reports/learners/${w.kid.id}?from=2026-01-01`)).status).toBe(400)
    expect((await t.http().get(`${A}${reportPath(org, 'learners')}`)).status).toBe(401)
  })
})
