// Phase 5.3 WP-2 to WP-6 (backend): concurrency and staff enrollment (WP-2), archived-class rules and admin-only
// archiving (WP-3), platform oversight (D5.3-11), the organization class list (WP-4), learner transfers (WP-5) and
// former-learner history (WP-6). Every refusal is checked against the server's state, not only its status code.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { AuditService } from '../src/audit/audit.service'
import { register, school, student, testApp, webContent, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })
afterEach(() => { jest.restoreAllMocks() })

const A = '/api/v1'
const http = () => t.http()
const as = (who: Account) => ({ get: (p: string) => http().get(`${A}${p}`).set(who.auth), post: (p: string, b?: object) => http().post(`${A}${p}`).set(who.auth).send(b ?? {}), patch: (p: string, b: object) => http().patch(`${A}${p}`).set(who.auth).send(b), del: (p: string) => http().delete(`${A}${p}`).set(who.auth) })
const events = async (action?: string) => (await t.prisma.auditEvent.findMany({ where: action ? { action } : { action: { startsWith: 'enrollment.' } }, orderBy: { id: 'asc' } }))
const classEvents = async () => (await t.prisma.auditEvent.findMany({ where: { action: { startsWith: 'class.' } } })).filter((e) => e.action !== 'class.created')

/** A school (admin = its creator) with a second teacher (not an admin) who teaches class B; class A has two learners. */
async function world() {
  const s = await school(t)
  const teacher = await register(t, 'tom', 'teacher')
  expect((await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'tom', role: 'teacher' })).status).toBe(201)
  const classB = (await as(teacher).post('/classes', { organizationId: s.org.id, name: 'Class B' })).body
  const classC = (await as(s.teacher).post('/classes', { organizationId: s.org.id, name: 'Class C' })).body
  const kid = await student(t, 'kid', s.cls.joinCode)
  const kid2 = await student(t, 'kid2', s.cls.joinCode)
  return { s, teacher, classB, classC, kid, kid2 }
}
const handIn = async (kid: Account, classId: string) => {
  const p = (await as(kid).post('/projects', { name: 'My page', type: 'programming', content: webContent() })).body
  const sub = await as(kid).post(`/classes/${classId}/submissions`, { projectId: p.id })
  expect(sub.status).toBe(201)
  return { project: p, submission: sub.body }
}
const activeIn = async (classId: string, userId: string) => t.prisma.enrollment.count({ where: { classId, userId, leftAt: null } })

describe('WP-2: simultaneous joins, staff enrollment, stale edits', () => {
  test('five simultaneous first joins of one learner: one joined:true, four "already enrolled"; one enrollment, one membership, one event', async () => {
    const s = await school(t)
    const kid = await register(t, 'kid')
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => as(kid).post('/classes/join', { code: s.cls.joinCode })))
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200, 200])
    expect(answers.filter((r) => r.body.joined === true)).toHaveLength(1)
    expect(answers.filter((r) => r.body.joined === false)).toHaveLength(4)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: kid.id } })).toBe(1)
    expect(await t.prisma.membership.count({ where: { organizationId: s.org.id, userId: kid.id } })).toBe(1)
    expect((await events('enrollment.joined')).length).toBe(1)
  })

  test('staff never enroll as learners: teacher accounts, and organization staff whatever their account role → 409 staff_cannot_enroll; nothing created', async () => {
    const { s, teacher, classB } = await world()
    const outsideTeacher = await register(t, 'otto', 'teacher')
    const promoted = await register(t, 'promoted') // a learner-role account made a teacher of the organization
    await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'promoted', role: 'teacher' })
    const before = { enrollments: await t.prisma.enrollment.count(), memberships: await t.prisma.membership.count(), events: (await events()).length }
    for (const who of [outsideTeacher, promoted, teacher]) {
      const r = await as(who).post('/classes/join', { code: s.cls.joinCode })
      expect([r.status, r.body.error?.code]).toEqual([409, 'staff_cannot_enroll'])
    }
    // The admin (a teacher account) joining another class of the organization: refused as well.
    expect((await as(s.teacher).post('/classes/join', { code: classB.joinCode })).body.error.code).toBe('staff_cannot_enroll')
    expect({ enrollments: await t.prisma.enrollment.count(), memberships: await t.prisma.membership.count(), events: (await events()).length }).toEqual(before)
    // The class's own teacher still gets the harmless answer.
    expect((await as(teacher).post('/classes/join', { code: classB.joinCode })).body).toMatchObject({ joined: false, class: { relation: 'teacher' } })
  })

  test('expectedRevision: a stale class edit is refused (409 stale_revision with the current revision) and changes nothing; rotation raises the revision', async () => {
    const s = await school(t)
    const rev = (await as(s.teacher).get(`/classes/${s.cls.id}`)).body.revision
    expect(rev).toEqual(expect.any(Number))
    const ok = await as(s.teacher).patch(`/classes/${s.cls.id}`, { name: 'Renamed', expectedRevision: rev })
    expect([ok.status, ok.body.revision]).toEqual([200, rev + 1])
    const stale = await as(s.teacher).patch(`/classes/${s.cls.id}`, { joinCodeEnabled: false, expectedRevision: rev })
    expect([stale.status, stale.body.error.code, stale.body.error.currentRevision]).toEqual([409, 'stale_revision', rev + 1])
    expect((await t.prisma.classRoom.findUniqueOrThrow({ where: { id: s.cls.id } })).joinCodeEnabled).toBe(true)
    const rotated = await as(s.teacher).post(`/classes/${s.cls.id}/join-code`)
    expect(rotated.body.revision).toBe(rev + 2)
    expect((await as(s.teacher).patch(`/classes/${s.cls.id}`, { name: 'Again', expectedRevision: rev + 1 })).status).toBe(409)
    expect(await classEvents()).toHaveLength(1) // the rotation only
    // Without expectedRevision the old behaviour stays (backward compatible).
    expect((await as(s.teacher).patch(`/classes/${s.cls.id}`, { name: 'Last' })).status).toBe(200)
  })

  test('two simultaneous edits prepared on the same revision: exactly one wins, the other is told it is stale', async () => {
    const s = await school(t)
    const rev = (await as(s.teacher).get(`/classes/${s.cls.id}`)).body.revision
    const both = await Promise.all([
      as(s.teacher).patch(`/classes/${s.cls.id}`, { joinCodeEnabled: false, expectedRevision: rev }),
      as(s.teacher).patch(`/classes/${s.cls.id}`, { classroomSignInEnabled: true, expectedRevision: rev }),
    ])
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect((await classEvents()).length).toBe(1)
  })
})

describe('WP-3: admin-only archiving and archived-class rules', () => {
  test('only an organization admin archives or restores; a teacher of the class gets 403 and nothing changes', async () => {
    const { s, teacher, classB } = await world()
    for (const archived of [true, false]) {
      const r = await as(teacher).patch(`/classes/${classB.id}`, { archived })
      expect([r.status, r.body.error.code]).toEqual([403, 'forbidden'])
    }
    expect((await t.prisma.classRoom.findUniqueOrThrow({ where: { id: classB.id } })).archivedAt).toBeNull()
    expect(await classEvents()).toEqual([])
    // The admin does not teach class B and may still archive and restore it.
    expect((await as(s.teacher).patch(`/classes/${classB.id}`, { archived: true })).body.archivedAt).toEqual(expect.any(String))
    expect((await as(s.teacher).patch(`/classes/${classB.id}`, { archived: false })).body.archivedAt).toBeNull()
    expect((await classEvents()).map((e) => [e.action, e.actorId])).toEqual([['class.archived', s.teacher.id], ['class.restored', s.teacher.id]])
  })

  test('archiving an archived class (and restoring an active one) changes nothing: same archivedAt, same revision, no event', async () => {
    const s = await school(t)
    const first = (await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: true })).body
    const again = await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: true })
    expect([again.status, again.body.archivedAt, again.body.revision]).toEqual([200, first.archivedAt, first.revision])
    await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: false })
    const active = await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: false })
    expect([active.status, active.body.archivedAt]).toEqual([200, null])
    expect((await classEvents()).map((e) => e.action)).toEqual(['class.archived', 'class.restored'])
  })

  test('an archived class refuses every change (409 class_archived) and keeps every record; staff can still read it', async () => {
    const { s, teacher, classB, kid, kid2 } = await world()
    const { project, submission } = await handIn(kid, s.cls.id)
    const asg = (await as(s.teacher).post('/assignments', { classId: s.cls.id, title: 'Before archive', projectType: 'programming' })).body
    const managed = (await as(s.teacher).post(`/classes/${s.cls.id}/students`, { learners: [{ displayName: 'Managed One' }] })).body.created[0].user
    await as(s.teacher).post(`/classes/${s.cls.id}/teachers`, { userId: teacher.id })
    const late = await register(t, 'late') // registered before the snapshot (registration writes its own audit event)
    expect((await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: true })).status).toBe(200)
    const snapshot = async () => JSON.stringify({
      cls: await t.prisma.classRoom.findUniqueOrThrow({ where: { id: s.cls.id } }),
      enrollments: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }),
      teachers: await t.prisma.classTeacher.findMany({ orderBy: [{ classId: 'asc' }, { userId: 'asc' }] }),
      assignments: await t.prisma.assignment.findMany({ orderBy: { id: 'asc' } }),
      submissions: await t.prisma.submission.findMany({ orderBy: { id: 'asc' } }),
      audit: await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } }),
    })
    const before = await snapshot()
    const c = `/classes/${s.cls.id}`
    const refused: [string, () => Promise<{ status: number; body: { error?: { code?: string } } }>][] = [
      ['rename', () => as(s.teacher).patch(c, { name: 'x' })],
      ['code off', () => as(s.teacher).patch(c, { joinCodeEnabled: false })],
      ['sign-in on', () => as(s.teacher).patch(c, { classroomSignInEnabled: true })],
      ['restore + rename', () => as(s.teacher).patch(c, { archived: false, name: 'x' })],
      ['rotate', () => as(s.teacher).post(`${c}/join-code`)],
      ['create learners', () => as(s.teacher).post(`${c}/students`, { learners: [{ displayName: 'New' }] })],
      ['import preview', () => as(s.teacher).post(`${c}/students/import/preview`, { csv: 'name\nNew\n' })],
      ['import', () => as(s.teacher).post(`${c}/students/import`, { csv: 'name\nNew\n', importKey: 'archived-0001' })],
      ['remove learner', () => as(s.teacher).del(`${c}/students/${kid2.id}`)],
      ['reset PIN', () => as(s.teacher).post(`${c}/students/${managed.id}/credential`)],
      ['add co-teacher', () => as(s.teacher).post(`${c}/teachers`, { userId: s.teacher.id })],
      ['remove co-teacher', () => as(s.teacher).del(`${c}/teachers/${teacher.id}`)],
      ['transfer out', () => as(s.teacher).post(`${c}/students/${kid2.id}/transfer`, { toClassId: classB.id })],
      ['transfer in', () => as(teacher).post(`/classes/${classB.id}/students/${kid2.id}/transfer`, { toClassId: s.cls.id })],
      ['new assignment', () => as(s.teacher).post('/assignments', { classId: s.cls.id, title: 'After archive', projectType: 'programming' })],
      ['edit assignment', () => as(s.teacher).patch(`/assignments/${asg.id}`, { title: 'Changed' })],
      ['review', () => as(s.teacher).post(`/submissions/${submission.id}/review`, { feedback: 'Nice' })],
      ['learner leaves', () => as(kid2).del(`${c}/enrollment`)],
    ]
    for (const [name, send] of refused) {
      const r = await send()
      expect([name, r.status, r.body.error?.code]).toEqual([name, 409, 'class_archived'])
    }
    // Learners of an archived class cannot use it: 403 class_archived for the class and its activities.
    for (const [name, send] of [
      ['learner opens class', () => as(kid).get(c)],
      ['learner hands in', () => as(kid).post(`${c}/submissions`, { projectId: project.id })],
    ] as const) {
      const r = await send()
      expect([name, r.status, r.body.error?.code]).toEqual([name, 403, 'class_archived'])
    }
    expect((await as(kid).post(`/assignments/${asg.id}/start`)).status).toBe(404)
    // Joining and class sign-in: as for an unknown code.
    expect((await as(late).post('/classes/join', { code: s.cls.joinCode })).status).toBe(404)
    expect((await http().get(`${A}/auth/class-lookup/${s.cls.joinCode}`)).status).toBe(404)
    expect(await snapshot()).toBe(before)

    // History stays readable: the learner's own work; the staff's class views.
    expect((await as(kid).get('/submissions')).body.items.map((x: { id: string }) => x.id)).toEqual([submission.id])
    expect((await as(kid).get(`/submissions/${submission.id}`)).status).toBe(200)
    expect((await as(kid).get(`/projects/${project.id}`)).status).toBe(200)
    expect((await as(kid).get('/assignments')).body.items.map((x: { id: string }) => x.id)).not.toContain(asg.id)
    const kidClasses = (await as(kid).get('/classes')).body
    expect(kidClasses.find((x: { id: string }) => x.id === s.cls.id)?.archivedAt).toEqual(expect.any(String))
    for (const who of [s.teacher, teacher]) {
      for (const p of [c, `${c}/students`, `${c}/students/former`, `${c}/progress`, `${c}/challenge-progress`, `${c}/submissions`, `/assignments?classId=${s.cls.id}`, `/assignments/${asg.id}/progress`, `/submissions/${submission.id}`]) {
        expect([p, (await as(who).get(p)).status]).toEqual([p, 200])
      }
    }
  })

  test('after a restore the class works again: assignments, hand-ins, joining by code', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: true })
    await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: false })
    expect((await as(s.teacher).post('/assignments', { classId: s.cls.id, title: 'After restore', projectType: 'programming' })).status).toBe(201)
    expect((await as(kid).get(`/classes/${s.cls.id}`)).status).toBe(200)
    await handIn(kid, s.cls.id)
    const late = await register(t, 'late')
    expect((await as(late).post('/classes/join', { code: s.cls.joinCode })).body.joined).toBe(true)
  })

  test('platform oversight (D5.3-11): a platform admin who is not a member can read, never change', async () => {
    const { s, kid } = await world()
    const pa = await register(t, 'platform', 'teacher')
    await t.prisma.user.update({ where: { id: pa.id }, data: { role: 'platform_admin' } })
    for (const p of [`/organizations/${s.org.id}`, `/organizations/${s.org.id}/members`, `/organizations/${s.org.id}/classes`, `/classes/${s.cls.id}`, `/classes/${s.cls.id}/students`, `/classes/${s.cls.id}/progress`]) {
      expect([p, (await as(pa).get(p)).status]).toEqual([p, 200])
    }
    expect((await as(pa).get(`/classes/${s.cls.id}`)).body.joinCode).toBeUndefined()
    const before = JSON.stringify({ c: await t.prisma.classRoom.findMany(), m: await t.prisma.membership.findMany({ orderBy: { id: 'asc' } }), e: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }), o: await t.prisma.organization.findMany() })
    for (const [name, send] of [
      ['rename org', () => as(pa).patch(`/organizations/${s.org.id}`, { name: 'Taken over' })],
      ['add member', () => as(pa).post(`/organizations/${s.org.id}/members`, { login: 'kid', role: 'admin' })],
      ['remove member', () => as(pa).del(`/organizations/${s.org.id}/members/${kid.id}`)],
      ['archive', () => as(pa).patch(`/classes/${s.cls.id}`, { archived: true })],
      ['rename class', () => as(pa).patch(`/classes/${s.cls.id}`, { name: 'x' })],
      ['rotate', () => as(pa).post(`/classes/${s.cls.id}/join-code`)],
      ['remove learner', () => as(pa).del(`/classes/${s.cls.id}/students/${kid.id}`)],
      ['create class', () => as(pa).post('/classes', { organizationId: s.org.id, name: 'Mine' })],
      ['new assignment', () => as(pa).post('/assignments', { classId: s.cls.id, title: 'x', projectType: 'programming' })],
    ] as const) {
      expect([name, (await send()).status]).toEqual([name, 403])
    }
    expect(JSON.stringify({ c: await t.prisma.classRoom.findMany(), m: await t.prisma.membership.findMany({ orderBy: { id: 'asc' } }), e: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }), o: await t.prisma.organization.findMany() })).toBe(before)
  })
})

describe('WP-4: the organization class list', () => {
  test('admins see every class with its state and counts, filtered and paged; teachers and learners 403; other organizations 404', async () => {
    const { s, teacher, classB, classC, kid, kid2 } = await world()
    await as(s.teacher).del(`/classes/${s.cls.id}/students/${kid2.id}`)
    await as(s.teacher).patch(`/classes/${classC.id}`, { archived: true })
    const list = await as(s.teacher).get(`/organizations/${s.org.id}/classes`)
    expect(list.status).toBe(200)
    const byId = Object.fromEntries(list.body.items.map((c: { id: string }) => [c.id, c]))
    expect(Object.keys(byId).sort()).toEqual([s.cls.id, classB.id, classC.id].sort())
    expect(byId[s.cls.id]).toMatchObject({ name: s.cls.name, archivedAt: null, teacherCount: 1, learnerCount: 1, formerLearnerCount: 1, joinCodeEnabled: true })
    expect(byId[classC.id].archivedAt).toEqual(expect.any(String))
    expect(JSON.stringify(list.body)).not.toContain(s.cls.joinCode)
    expect((await as(s.teacher).get(`/organizations/${s.org.id}/classes?status=archived`)).body.items.map((c: { id: string }) => c.id)).toEqual([classC.id])
    expect((await as(s.teacher).get(`/organizations/${s.org.id}/classes?status=active`)).body.items).toHaveLength(2)
    const p1 = await as(s.teacher).get(`/organizations/${s.org.id}/classes?limit=2`)
    expect([p1.body.items.length, !!p1.body.nextCursor]).toEqual([2, true])
    const p2 = await as(s.teacher).get(`/organizations/${s.org.id}/classes?limit=2&cursor=${encodeURIComponent(p1.body.nextCursor)}`)
    expect([p2.body.items.length, p2.body.nextCursor]).toEqual([1, null])
    expect((await as(s.teacher).get(`/organizations/${s.org.id}/classes?status=bogus`)).status).toBe(400)
    expect((await as(teacher).get(`/organizations/${s.org.id}/classes`)).status).toBe(403)
    expect((await as(kid).get(`/organizations/${s.org.id}/classes`)).status).toBe(403)
    const other = await school(t, 'otto')
    expect((await as(other.teacher).get(`/organizations/${s.org.id}/classes`)).status).toBe(404)
    // Someone else's cursor is refused.
    expect((await as(other.teacher).get(`/organizations/${other.org.id}/classes?cursor=${encodeURIComponent(p1.body.nextCursor)}`)).status).toBe(400)
  })
})

describe('WP-5: learner transfers', () => {
  /** Everything the learner owns or produced, by id (the transfer must leave all of it exactly as it was). */
  const owned = async (userId: string) => JSON.stringify({
    user: await t.prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    memberships: await t.prisma.membership.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    projects: await t.prisma.project.findMany({ where: { ownerId: userId }, orderBy: { id: 'asc' } }),
    submissions: await t.prisma.submission.findMany({ where: { ownerId: userId }, orderBy: { id: 'asc' } }),
    lessons: await t.prisma.lessonProgress.findMany({ where: { userId }, orderBy: { unitId: 'asc' } }),
    achievements: await t.prisma.userAchievement.findMany({ where: { userId }, orderBy: { key: 'asc' } }),
  })

  test('an admin moves a learner: the source enrollment ends, the destination starts; identity, work and progress unchanged; two events, same time', async () => {
    const { s, classB, kid } = await world()
    await handIn(kid, s.cls.id)
    expect((await http().put(`${A}/progress/lessons/AI-N-U1`).set(kid.auth).send({ correct: 1, total: 1 })).status).toBeLessThan(300)
    const before = await owned(kid.id)
    const r = await as(s.teacher).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: classB.id })
    expect([r.status, r.body]).toEqual([200, { userId: kid.id, fromClassId: s.cls.id, toClassId: classB.id }])
    expect([await activeIn(s.cls.id, kid.id), await activeIn(classB.id, kid.id)]).toEqual([0, 1])
    expect((await t.prisma.enrollment.findFirstOrThrow({ where: { classId: s.cls.id, userId: kid.id } })).leftAt).toEqual(expect.any(Date))
    expect(await owned(kid.id)).toBe(before)
    const out = await events('enrollment.transferred_out')
    const inn = await events('enrollment.transferred_in')
    expect([out.length, inn.length]).toEqual([1, 1])
    expect([out[0].actorId, out[0].entityId, out[0].relatedEntityId, out[0].organizationId]).toEqual([s.teacher.id, kid.id, s.cls.id, s.org.id])
    expect([inn[0].entityId, inn[0].relatedEntityId]).toEqual([kid.id, classB.id])
    expect(inn[0].at.getTime()).toBe(out[0].at.getTime())
    // The learner now sees class B and not class A; the old hand-in is still theirs and still the old class's.
    expect((await as(kid).get(`/classes/${classB.id}`)).status).toBe(200)
    expect((await as(kid).get(`/classes/${s.cls.id}`)).status).toBe(404)
    expect((await as(s.teacher).get(`/classes/${s.cls.id}/submissions`)).body.items.map((x: { ownerId: string }) => x.ownerId)).toEqual([kid.id])
  })

  test('a teacher of both classes may transfer; a teacher of one class, a learner and an outsider may not; nothing changes', async () => {
    const { s, teacher, classB, classC, kid } = await world()
    const before = JSON.stringify(await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }))
    expect((await as(teacher).post(`/classes/${classB.id}/students/${kid.id}/transfer`, { toClassId: s.cls.id })).status).toBe(404) // kid is not in B
    expect((await as(kid).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: classB.id })).status).toBe(403)
    const other = await school(t, 'otto')
    expect((await as(other.teacher).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: other.cls.id })).status).toBe(404)
    // Tom teaches B; add him to A as a co-teacher, but not to C: A → C is refused, A → B allowed.
    await as(s.teacher).post(`/classes/${s.cls.id}/teachers`, { userId: teacher.id })
    expect((await as(teacher).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: classC.id })).status).toBe(404) // C not visible to Tom
    expect(JSON.stringify(await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }))).toBe(before)
    expect((await as(teacher).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: classB.id })).status).toBe(200)
  })

  test('refusals: same class 422, another organization 404, archived destination or source 409, not enrolled 404, already in the destination 409', async () => {
    const { s, classB, classC, kid } = await world()
    const other = await school(t, 'otto')
    await as(s.teacher).patch(`/classes/${classC.id}`, { archived: true })
    const state = async () => JSON.stringify({ e: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }), a: await events() })
    const tr = (from: string, user: string, to: string) => as(s.teacher).post(`/classes/${from}/students/${user}/transfer`, { toClassId: to })
    const before = await state()
    const cases: [string, () => ReturnType<typeof tr>, number, string][] = [
      ['same class', () => tr(s.cls.id, kid.id, s.cls.id), 422, 'same_class'],
      ['other organization', () => tr(s.cls.id, kid.id, other.cls.id), 404, 'not_found'],
      ['archived destination', () => tr(s.cls.id, kid.id, classC.id), 409, 'class_archived'],
      ['archived source', () => tr(classC.id, kid.id, s.cls.id), 409, 'class_archived'],
      ['not enrolled in source', () => tr(classB.id, kid.id, s.cls.id), 404, 'not_found'],
    ]
    for (const [name, send, status, code] of cases) {
      const r = await send()
      expect([name, r.status, r.body.error?.code]).toEqual([name, status, code])
    }
    expect(await state()).toBe(before)
    // Already in the destination: the learner joins B with its code, then a transfer A → B is refused and changes nothing.
    await as(kid).post('/classes/join', { code: classB.joinCode })
    const both = await state()
    const dup = await tr(s.cls.id, kid.id, classB.id)
    expect([dup.status, dup.body.error.code]).toEqual([409, 'already_enrolled'])
    expect(await state()).toBe(both)
    expect([await activeIn(s.cls.id, kid.id), await activeIn(classB.id, kid.id)]).toEqual([1, 1])
  })

  test('moving back re-activates the old enrollment (one row per class); concurrent transfers of one learner: one wins, one active enrollment', async () => {
    const { s, classB, classC, kid } = await world()
    const tr = (from: string, to: string) => as(s.teacher).post(`/classes/${from}/students/${kid.id}/transfer`, { toClassId: to })
    expect((await tr(s.cls.id, classB.id)).status).toBe(200)
    expect((await tr(classB.id, s.cls.id)).status).toBe(200)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: kid.id } })).toBe(1)
    expect(await activeIn(s.cls.id, kid.id)).toBe(1)
    const race = await Promise.all([tr(s.cls.id, classB.id), tr(s.cls.id, classC.id), as(s.teacher).del(`/classes/${s.cls.id}/students/${kid.id}`)])
    expect(race.filter((r) => r.status === 200 || r.status === 204)).toHaveLength(1)
    const active = await t.prisma.enrollment.count({ where: { userId: kid.id, leftAt: null } })
    expect(active).toBeLessThanOrEqual(1)
    expect(await activeIn(s.cls.id, kid.id)).toBe(0)
  })

  test('a failed audit write rolls the whole transfer back', async () => {
    const { s, classB, kid } = await world()
    const before = JSON.stringify({ e: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }), a: await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } }) })
    const audit = t.app.get(AuditService)
    const real = audit.recordLifecycle.bind(audit)
    let calls = 0
    jest.spyOn(audit, 'recordLifecycle').mockImplementation(async (tx, e) => { calls++; if (e.action === 'enrollment.transferred_in') throw new Error('audit store unavailable'); return real(tx, e) })
    expect((await as(s.teacher).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: classB.id })).status).toBe(500)
    expect(calls).toBe(2)
    expect(JSON.stringify({ e: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }), a: await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } }) })).toBe(before)
  })
})

describe('Phase 5.3 remediation: staff/learner separation and archived-class sharing', () => {
  const promote = (s: { teacher: Account; org: { id: string } }, login: string, role: 'teacher' | 'admin' | 'student') => as(s.teacher).post(`/organizations/${s.org.id}/members`, { login, role })

  test('a learner made staff keeps the enrollment as history but no learner access; nobody reviews their own hand-in', async () => {
    const { s, kid, kid2 } = await world()
    const asg = (await as(s.teacher).post('/assignments', { classId: s.cls.id, title: 'Before promotion', projectType: 'programming' })).body
    const { project, submission } = await handIn(kid, s.cls.id)
    const enrollmentBefore = await t.prisma.enrollment.findFirstOrThrow({ where: { classId: s.cls.id, userId: kid.id } })
    const submissionBefore = await t.prisma.submission.findUniqueOrThrow({ where: { id: submission.id } })

    // Promoted to teacher through the unchanged 5.1 route: no longer a learner of the class.
    expect((await promote(s, 'kid', 'teacher')).status).toBe(201)
    expect((await as(kid).post(`/assignments/${asg.id}/start`)).status).toBe(404)
    expect((await as(kid).post(`/classes/${s.cls.id}/submissions`, { projectId: project.id })).status).toBe(404)
    expect((await as(kid).post(`/assignments/${asg.id}/submissions`, { projectId: project.id })).status).toBe(404)
    expect((await as(kid).get('/assignments')).body.items.map((a: { id: string }) => a.id)).not.toContain(asg.id)

    // Also a co-teacher of that same class: still no learner actions (403), and no review of their own hand-in (403).
    expect((await as(s.teacher).post(`/classes/${s.cls.id}/teachers`, { userId: kid.id })).status).toBe(204)
    for (const r of [await as(kid).post(`/assignments/${asg.id}/start`), await as(kid).post(`/classes/${s.cls.id}/submissions`, { projectId: project.id })]) {
      expect([r.status, r.body.error.code]).toEqual([403, 'forbidden'])
    }
    const selfReview = await as(kid).post(`/submissions/${submission.id}/review`, { feedback: 'Great work, me' })
    expect([selfReview.status, selfReview.body.error.code]).toEqual([403, 'forbidden'])

    // An organization admin: still no self-review.
    expect((await promote(s, 'kid', 'admin')).status).toBe(201)
    const adminSelf = await as(kid).post(`/submissions/${submission.id}/review`, { feedback: 'Approved by me' })
    expect([adminSelf.status, adminSelf.body.error.code]).toEqual([403, 'forbidden'])

    // History unchanged: the same enrollment row (still active), the same hand-in, still the person's own.
    expect(await t.prisma.enrollment.findFirstOrThrow({ where: { classId: s.cls.id, userId: kid.id } })).toEqual(enrollmentBefore)
    expect(await t.prisma.submission.findUniqueOrThrow({ where: { id: submission.id } })).toEqual(submissionBefore)
    expect((await as(kid).get('/submissions')).body.items.map((x: { id: string }) => x.id)).toEqual([submission.id])
    expect((await as(kid).get(`/projects/${project.id}`)).status).toBe(200)

    // Normal workflows: another learner starts and hands in; teachers (the promoted one included) review it.
    const started = await as(kid2).post(`/assignments/${asg.id}/start`)
    expect(started.status).toBe(200)
    const handed = await as(kid2).post(`/assignments/${asg.id}/submissions`, { projectId: started.body.id })
    expect(handed.status).toBe(201)
    expect((await as(s.teacher).post(`/submissions/${handed.body.id}/review`, { feedback: 'Well done' })).status).toBe(200)
    expect((await as(kid).post(`/submissions/${handed.body.id}/review`, { feedback: 'Second look' })).status).toBe(200)
    // A teacher still reviews the promoted person's earlier hand-in (it is someone else's to review).
    expect((await as(s.teacher).post(`/submissions/${submission.id}/review`, { feedback: 'Reviewed by the admin' })).status).toBe(200)
  })

  test('one current-learner rule: promoted learners leave current lists, counts, reports, PIN sign-in and learner tools; they stay as "staff" history; demotion restores them', async () => {
    const { s, classC, kid, kid2 } = await world()
    const c = `/classes/${s.cls.id}`
    await as(s.teacher).patch(c, { classroomSignInEnabled: true })
    const managed = (await as(s.teacher).post(`${c}/students`, { learners: [{ displayName: 'Peace Managed' }] })).body.created[0]
    const pinLogin = (pin: string = managed.oneTimeCredential) => http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: managed.user.id, pin })
    const lookupNames = async () => (await http().get(`${A}/auth/class-lookup/${s.cls.joinCode}`)).body.learners.map((l: { displayName: string }) => l.displayName)
    expect((await pinLogin()).status).toBe(200) // a normal learner signs in with the class code and PIN
    // The answer a real learner gets for a wrong PIN (same length), to compare the staff refusal with below.
    const pin = managed.oneTimeCredential as string
    const wrongPin = await pinLogin(pin.slice(0, -1) + (pin.endsWith('0') ? '1' : '0'))
    expect([wrongPin.status, wrongPin.body.error.code]).toEqual([401, 'invalid_credentials'])
    const asg = (await as(s.teacher).post('/assignments', { classId: s.cls.id, title: 'Rule check', projectType: 'programming' })).body
    const { submission } = await handIn(kid, s.cls.id)
    expect((await http().put(`${A}/challenges/progress/ai/teach-fruit`).set(kid.auth).send({ attempts: 1, completedAt: new Date().toISOString(), xpAwarded: 20 })).status).toBeLessThan(300)
    const kept = async () => JSON.stringify({
      enrollments: await t.prisma.enrollment.findMany({ where: { userId: { in: [kid.id, managed.user.id] } }, orderBy: { id: 'asc' } }),
      submissions: await t.prisma.submission.findMany({ where: { ownerId: kid.id } }),
      versions: await t.prisma.projectVersion.findMany({ where: { project: { ownerId: kid.id } }, orderBy: { id: 'asc' } }),
      challenges: await t.prisma.challengeProgress.findMany({ where: { userId: kid.id } }),
      lifecycleEvents: await t.prisma.auditEvent.findMany({ where: { entityId: { in: [kid.id, managed.user.id] }, action: { startsWith: 'enrollment.' } }, orderBy: { id: 'asc' } }),
    })
    const before = await kept()
    const ids = async (p: string) => ((await as(s.teacher).get(p)).body.items as { userId?: string; id?: string }[]).map((x) => x.userId ?? x.id).sort()
    const learnerCount = async () => (await as(s.teacher).get(`/organizations/${s.org.id}/classes`)).body.items.find((x: { id: string }) => x.id === s.cls.id).learnerCount
    expect([await learnerCount(), (await lookupNames()).includes('Peace Managed')]).toEqual([3, true])

    // Promotions through the unchanged 5.1 route: the registered learner to teacher, the managed learner to admin.
    expect((await promote(s, 'kid', 'teacher')).status).toBe(201)
    expect((await promote(s, managed.user.username, 'admin')).status).toBe(201)

    // Current lists and counts: only kid2 is a current learner.
    expect(await ids(`${c}/students`)).toEqual([kid2.id])
    expect(await ids(`${c}/progress`)).toEqual([kid2.id])
    expect((await ids(`${c}/challenge-progress`)).includes(kid.id)).toBe(false)
    expect((await as(s.teacher).get(`/assignments/${asg.id}/progress`)).body.total).toBe(1)
    expect(await learnerCount()).toBe(1)
    // History: include=former marks them `staff` — not former; the former list does not claim they left.
    const history = Object.fromEntries(((await as(s.teacher).get(`${c}/progress?include=former`)).body.items as { userId: string; membership: string }[]).map((r) => [r.userId, r.membership]))
    expect(history).toEqual({ [kid.id]: 'staff', [kid2.id]: 'current', [managed.user.id]: 'staff' })
    expect((await as(s.teacher).get(`${c}/students/former`)).body.items).toEqual([])
    expect((await as(s.teacher).get(`/submissions/${submission.id}`)).status).toBe(200) // their hand-in stays readable

    // Their own class list does not offer the class as a learner relationship (it would answer 404), so the app loads.
    const mine = (await as(kid).get('/classes')).body as { id: string; relation: string }[]
    expect(mine.some((x) => x.id === s.cls.id && x.relation === 'student')).toBe(false)
    for (const x of mine) expect([x.id, (await as(kid).get(`/classes/${x.id}`)).status]).toEqual([x.id, 200])

    // Learner PIN sign-in: the promoted admin is not offered and is refused exactly like a wrong PIN.
    expect(await lookupNames()).toEqual(['kid2'])
    const refused = await pinLogin() // the correct PIN, but they are now staff
    expect([refused.status, refused.body.error.code, refused.body.error.message]).toEqual([wrongPin.status, wrongPin.body.error.code, wrongPin.body.error.message])
    // Staff sign in through their own flow (password).
    expect((await http().post(`${A}/auth/login`).send({ login: 'kid', password: 'correct horse battery staple' })).status).toBe(200)

    // Learner tools never reach staff: no PIN/password reset by a class teacher, no transfer as a learner.
    expect((await as(s.teacher).post(`${c}/students/${managed.user.id}/credential`)).status).toBe(404)
    expect((await as(s.teacher).post(`${c}/students/${kid.id}/transfer`, { toClassId: classC.id })).status).toBe(404)
    expect(await kept()).toBe(before) // enrollments, hand-ins, snapshots, challenge records and lifecycle events unchanged

    // Normal workflows: the current learner still starts and hands in; normal PIN sign-in works for them.
    expect((await as(kid2).post(`/assignments/${asg.id}/start`)).status).toBe(200)

    // Demotion back to learner (D5-6 allows it: they teach nothing): current again, with no data change at all.
    expect((await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: managed.user.username, role: 'student' })).status).toBe(201)
    expect(await ids(`${c}/students`)).toEqual([kid2.id, managed.user.id].sort())
    expect(await learnerCount()).toBe(2)
    expect((await pinLogin()).status).toBe(200)
    expect((await lookupNames()).sort()).toEqual(['kid2', 'Peace Managed'].sort())
    expect(await kept()).toBe(before)
  })

  test('class-only projects: current learners only — a promoted classmate loses access, regains it on demotion; teachers keep it; admins unchanged; own projects and hand-ins unaffected', async () => {
    const { s, kid, kid2 } = await world()
    const shared = await handIn(kid2, s.cls.id)
    expect((await as(kid2).patch(`/projects/${shared.project.id}`, { visibility: 'class' })).status).toBe(200)
    const snapshot = JSON.stringify((await as(s.teacher).get(`/submissions/${shared.submission.id}`)).body.content)
    const own = (await as(kid).post('/projects', { name: 'Kid personal', type: 'programming', content: webContent() })).body
    // An admin of the organization who does not teach the class: whatever the existing model gives them (no class-only access).
    const adm = await register(t, 'adm', 'teacher')
    expect((await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'adm', role: 'admin' })).status).toBe(201)
    const view = (who: Account) => as(who).get(`/projects/${shared.project.id}`)
    const adminBefore = (await view(adm)).status

    // A current learner sees a classmate's class-only project; the class teacher too.
    expect([(await view(kid)).status, (await view(s.teacher)).status]).toEqual([200, 200])

    // Promoted to teacher (unchanged 5.1 route): the old enrollment grants nothing any more.
    expect((await promote(s, 'kid', 'teacher')).status).toBe(201)
    expect((await view(kid)).status).toBe(404)
    expect((await as(kid).get(`/projects/${shared.project.id}/content`)).status).toBe(404)
    expect((await view(s.teacher)).status).toBe(200) // the class teacher keeps access
    expect((await view(adm)).status).toBe(adminBefore) // the admin's access is exactly what it was
    expect(adminBefore).toBe(404)
    // The promoted person still manages their own personal project.
    expect((await as(kid).patch(`/projects/${own.id}`, { name: 'Kid personal, renamed' })).status).toBe(200)
    expect((await http().put(`${A}/projects/${own.id}/content`).set(kid.auth).send({ content: webContent('Still mine') })).status).toBe(200)
    // The hand-in stays readable to the teacher and unchanged; the enrollment row stays.
    const later = await as(s.teacher).get(`/submissions/${shared.submission.id}`)
    expect([later.status, JSON.stringify(later.body.content)]).toEqual([200, snapshot])
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: kid.id, leftAt: null } })).toBe(1)

    // Demotion back to learner (D5-6 allows it: they teach nothing): access returns, no data changed.
    expect((await promote(s, 'kid', 'student')).status).toBe(201)
    expect((await view(kid)).status).toBe(200)

    // The archived-class restriction still applies to current learners; restoring brings it back.
    await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: true })
    expect([(await view(kid)).status, (await view(s.teacher)).status]).toEqual([404, 200])
    await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: false })
    expect((await view(kid)).status).toBe(200)
  })

  test('an archived class shares no class-only project with classmates and takes no new class sharing; owners keep editing; teachers and hand-ins keep their history', async () => {
    const { s, kid, kid2 } = await world()
    const shared = await handIn(kid, s.cls.id)
    const other = await handIn(kid, s.cls.id)
    expect((await as(kid).patch(`/projects/${shared.project.id}`, { visibility: 'class' })).status).toBe(200)
    expect((await as(kid2).get(`/projects/${shared.project.id}`)).status).toBe(200) // active class: classmates see it
    const snapshot = (await as(s.teacher).get(`/submissions/${shared.submission.id}`)).body.content

    expect((await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: true })).status).toBe(200)
    expect((await as(kid2).get(`/projects/${shared.project.id}`)).status).toBe(404)
    expect((await as(s.teacher).get(`/projects/${shared.project.id}`)).status).toBe(200)
    const newShare = await as(kid).patch(`/projects/${other.project.id}`, { visibility: 'class' })
    expect([newShare.status, newShare.body.error.code]).toEqual([409, 'class_archived'])
    expect((await t.prisma.project.findUniqueOrThrow({ where: { id: other.project.id } })).visibility).toBe('private')

    // The owner still manages their own project: rename, save, checkpoint, change other settings.
    expect((await as(kid).patch(`/projects/${shared.project.id}`, { name: 'Renamed after archive' })).status).toBe(200)
    expect((await http().put(`${A}/projects/${shared.project.id}/content`).set(kid.auth).send({ content: webContent('Edited after archive') })).status).toBe(200)
    expect((await as(kid).post(`/projects/${shared.project.id}/versions`, { label: 'After archive' })).status).toBeLessThan(300)
    expect((await as(kid).patch(`/projects/${other.project.id}`, { visibility: 'private' })).status).toBe(200)

    // Hand-ins are immutable snapshots: the teacher still opens the original, unchanged by the later edits.
    const later = await as(s.teacher).get(`/submissions/${shared.submission.id}`)
    expect([later.status, JSON.stringify(later.body.content)]).toEqual([200, JSON.stringify(snapshot)])
    expect((await as(kid).get(`/submissions/${shared.submission.id}`)).status).toBe(200)

    // After a restore, classmates see the class-only project again.
    await as(s.teacher).patch(`/classes/${s.cls.id}`, { archived: false })
    expect((await as(kid2).get(`/projects/${shared.project.id}`)).status).toBe(200)
  })
})

describe('WP-6: former learners', () => {
  test('former learners are listed with how they left; the current roster and default report exclude them; include=former keeps them, marked', async () => {
    const { s, classB, kid, kid2 } = await world()
    const leaver = await student(t, 'leaver', s.cls.joinCode)
    const back = await student(t, 'back', s.cls.joinCode)
    await as(s.teacher).del(`/classes/${s.cls.id}/students/${kid2.id}`)
    await as(leaver).del(`/classes/${s.cls.id}/enrollment`)
    await as(s.teacher).post(`/classes/${s.cls.id}/students/${kid.id}/transfer`, { toClassId: classB.id })
    await as(back).del(`/classes/${s.cls.id}/enrollment`)
    await as(back).post('/classes/join', { code: s.cls.joinCode }) // rejoined: current again, not former
    const former = await as(s.teacher).get(`/classes/${s.cls.id}/students/former`)
    expect(former.status).toBe(200)
    const byUser = Object.fromEntries(former.body.items.map((x: { user: { id: string } }) => [x.user.id, x]))
    expect(Object.keys(byUser).sort()).toEqual([kid.id, kid2.id, leaver.id].sort())
    expect(byUser[kid2.id]).toMatchObject({ reason: 'removed', transferredTo: null, leftAt: expect.any(String) })
    expect(byUser[leaver.id].reason).toBe('left')
    expect(byUser[kid.id]).toMatchObject({ reason: 'transferred', transferredTo: { id: classB.id, name: 'Class B' } })
    expect(JSON.stringify(former.body)).not.toContain('"email"')
    const roster = (await as(s.teacher).get(`/classes/${s.cls.id}/students`)).body.items.map((u: { id: string }) => u.id)
    expect(roster).toEqual([back.id])
    expect((await as(s.teacher).get(`/classes/${classB.id}/students`)).body.items.map((u: { id: string }) => u.id)).toEqual([kid.id])
    const report = (await as(s.teacher).get(`/classes/${s.cls.id}/progress`)).body.items
    expect(report.map((r: { userId: string; membership: string }) => [r.userId, r.membership])).toEqual([[back.id, 'current']])
    const withFormer = (await as(s.teacher).get(`/classes/${s.cls.id}/progress?include=former`)).body.items
    expect(Object.fromEntries(withFormer.map((r: { userId: string; membership: string }) => [r.userId, r.membership]))).toEqual({ [back.id]: 'current', [kid.id]: 'former', [kid2.id]: 'former', [leaver.id]: 'former' })
    // Boundaries: a learner 403, another organization's teacher 404.
    expect((await as(back).get(`/classes/${s.cls.id}/students/former`)).status).toBe(403)
    const other = await school(t, 'otto')
    expect((await as(other.teacher).get(`/classes/${s.cls.id}/students/former`)).status).toBe(404)
    expect((await as(other.teacher).get(`/classes/${s.cls.id}/progress?include=former`)).status).toBe(404)
  })

  test('a former learner keeps their own work and progress; the class keeps their hand-ins', async () => {
    const { s, kid } = await world()
    const { project, submission } = await handIn(kid, s.cls.id)
    await as(s.teacher).del(`/classes/${s.cls.id}/students/${kid.id}`)
    expect((await as(kid).get(`/projects/${project.id}`)).status).toBe(200)
    expect((await as(kid).get(`/submissions/${submission.id}`)).status).toBe(200)
    expect((await as(s.teacher).get(`/submissions/${submission.id}`)).status).toBe(200)
    expect((await as(s.teacher).get(`/classes/${s.cls.id}/submissions`)).body.items.map((x: { id: string }) => x.id)).toEqual([submission.id])
    expect((await as(kid).get(`/classes/${s.cls.id}`)).status).toBe(404)
  })
})
