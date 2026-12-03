// Shared fixture for the Phase 5.4 WP-3 to WP-6 report tests (not a spec file itself). Every expected number in those
// specs is hand-calculated from this world; the comments there show the arithmetic.
//
// Organization "tessa school" (UTC) with three classes:
//   A "tessa class" (admin tessa) · B "Class B" (teacher tom) · C "Class C" (tessa; ARCHIVED at the end)
// People (display name = username):
//   kid A · twin A+B · idle B · cee C · mover A→B (transferred by tessa) · leaver A (left) · promo A (made a teacher,
//   enrollment open) · exstaff A (left, then made a teacher) · orphan A (membership removed directly: unclassified)
// Work: assignments A1 (A, by tessa), B1 (B, by tom), C1 (C, by tessa). kid hands in A1, reviewed by tessa. mover hands
// in B1, reviewed by tom. twin hands one project in to A and to B (2 versions, class ambiguous). kid has one lesson
// (35 XP). Activity today: kid, twin, cee.
import { register, school, student, webContent, type Account, type TestApp } from './helpers'

export const A = '/api/v1'
export const todayUtc = () => new Date().toISOString().slice(0, 10)

export const asUser = (t: TestApp, who: Account) => ({
  post: (p: string, b?: object) => t.http().post(`${A}${p}`).set(who.auth).send(b ?? {}),
  patch: (p: string, b: object) => t.http().patch(`${A}${p}`).set(who.auth).send(b),
  get: (p: string) => t.http().get(`${A}${p}`).set(who.auth),
  del: (p: string) => t.http().delete(`${A}${p}`).set(who.auth),
})

const qs = (o: Record<string, string | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&')
/** A report path with today as the default period. */
export const reportPath = (org: string, report: string, q: Record<string, string | undefined> = {}) => `/organizations/${org}/reports/${report}?${qs({ from: todayUtc(), to: todayUtc(), ...q })}`

export async function platformAdmin(t: TestApp, name = 'platform'): Promise<Account> {
  const pa = await register(t, name, 'teacher')
  await t.prisma.user.update({ where: { id: pa.id }, data: { role: 'platform_admin' } })
  return pa
}

export async function reportWorld(t: TestApp) {
  const as = (who: Account) => asUser(t, who)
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
  const mover = await student(t, 'mover', s.cls.joinCode)
  expect((await as(s.teacher).post(`/classes/${s.cls.id}/students/${mover.id}/transfer`, { toClassId: classB.id })).status).toBeLessThan(300)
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
  const asgB = (await as(tom).post('/assignments', { classId: classB.id, title: 'B1', projectType: 'programming' })).body
  await as(s.teacher).post('/assignments', { classId: classC.id, title: 'C1', projectType: 'programming' })
  const kidProject = (await as(kid).post(`/assignments/${asgA.id}/start`)).body
  const kidSub = (await as(kid).post(`/assignments/${asgA.id}/submissions`, { projectId: kidProject.id })).body
  expect((await as(s.teacher).post(`/submissions/${kidSub.id}/review`, { feedback: 'Good' })).status).toBe(200)
  const moverProject = (await as(mover).post(`/assignments/${asgB.id}/start`)).body
  const moverSub = (await as(mover).post(`/assignments/${asgB.id}/submissions`, { projectId: moverProject.id })).body
  expect((await as(tom).post(`/submissions/${moverSub.id}/review`, { feedback: 'Nice' })).status).toBe(200)
  const p = (await as(twin).post('/projects', { name: 'Twin page', type: 'programming', content: webContent() })).body
  expect((await as(twin).post(`/classes/${s.cls.id}/submissions`, { projectId: p.id })).status).toBe(201)
  expect((await as(twin).post(`/classes/${classB.id}/submissions`, { projectId: p.id })).status).toBe(201)
  await t.prisma.lessonProgress.create({ data: { userId: kid.id, unitId: 'u-fixture', completedAt: new Date(), correct: 3, total: 4, mastery: 'developing', xp: 35 } })
  await t.prisma.activityDay.createMany({ data: [kid, twin, cee].map((u) => ({ userId: u.id, day: todayUtc() })) })
  expect((await as(s.teacher).patch(`/classes/${classC.id}`, { archived: true })).status).toBe(200)
  const people = { kid, twin, idle, cee, mover, leaver, promo, exstaff, orphan }
  return { s, tom, classA: s.cls, classB, classC, asgA, asgB, ...people, people, allIds: [s.teacher.id, tom.id, ...Object.values(people).map((u) => u.id)] }
}
