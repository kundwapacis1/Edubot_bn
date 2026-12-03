import { register, school, student, testApp, wipe, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'

describe('organizations', () => {
  test('a teacher starts an organization and becomes its admin; a student cannot start one', async () => {
    const s = await school(t)
    const mine = await t.http().get(`${A}/organizations`).set(s.teacher.auth)
    expect(mine.body).toEqual([expect.objectContaining({ role: 'admin', organization: expect.objectContaining({ id: s.org.id }) })])
    const kid = await register(t, 'kid')
    expect((await t.http().post(`${A}/organizations`).set(kid.auth).send({ name: 'Mine', type: 'school' })).status).toBe(403)
  })

  test('non-members get 404, members who are students get 403 for the member list', async () => {
    const s = await school(t)
    const other = await school(t, 'otto')
    const kid = await student(t, 'kid', s.cls.joinCode)
    expect((await t.http().get(`${A}/organizations/${s.org.id}`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/organizations/${s.org.id}/members`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/organizations/${s.org.id}`).set(kid.auth)).status).toBe(200)
    expect((await t.http().get(`${A}/organizations/${s.org.id}/members`).set(kid.auth)).status).toBe(403)
    expect((await t.http().patch(`${A}/organizations/${s.org.id}`).set(kid.auth).send({ name: 'Hacked' })).status).toBe(403)
    expect((await t.http().patch(`${A}/organizations/${s.org.id}`).set(other.teacher.auth).send({ name: 'Hacked' })).status).toBe(404)
  })

  test('the last admin cannot leave; a member can leave on their own', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    expect((await t.http().delete(`${A}/organizations/${s.org.id}/members/${s.teacher.id}`).set(s.teacher.auth)).status).toBe(409)
    expect((await t.http().delete(`${A}/organizations/${s.org.id}/members/${s.teacher.id}`).set(kid.auth)).status).toBe(403)
    expect((await t.http().delete(`${A}/organizations/${s.org.id}/members/${kid.id}`).set(kid.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/classes/${s.cls.id}`).set(kid.auth)).status).toBe(404)
  })
})

describe('classes and enrollment', () => {
  test('a class can only be created in an organization where the caller teaches', async () => {
    const s = await school(t)
    const other = await school(t, 'otto')
    expect((await t.http().post(`${A}/classes`).set(other.teacher.auth).send({ organizationId: s.org.id, name: 'Sneaky' })).status).toBe(404)
    const kid = await student(t, 'kid', s.cls.joinCode)
    expect((await t.http().post(`${A}/classes`).set(kid.auth).send({ organizationId: s.org.id, name: 'Mine' })).status).toBe(403)
  })

  test('joining by code enrols the student; joining twice is harmless; a wrong or disabled code is 404', async () => {
    const s = await school(t)
    const kid = await register(t, 'kid')
    const j1 = await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode.toLowerCase() })
    expect(j1.body).toMatchObject({ joined: true, class: { id: s.cls.id } })
    expect((await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })).body.joined).toBe(false)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id } })).toBe(1)
    expect((await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: 'ZZZZZZ' })).status).toBe(404)
    await t.http().patch(`${A}/classes/${s.cls.id}`).set(s.teacher.auth).send({ joinCodeEnabled: false })
    const late = await register(t, 'late')
    expect((await t.http().post(`${A}/classes/join`).set(late.auth).send({ code: s.cls.joinCode })).status).toBe(404)
  })

  test('students see the class without its code; outsiders get 404; students get 403 for teacher actions', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const outsider = await register(t, 'outsider')
    const seen = await t.http().get(`${A}/classes/${s.cls.id}`).set(kid.auth)
    expect(seen.status).toBe(200)
    expect(seen.body.joinCode).toBeUndefined()
    expect((await t.http().get(`${A}/classes/${s.cls.id}`).set(outsider.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/classes/${s.cls.id}/students`).set(kid.auth)).status).toBe(403)
    expect((await t.http().patch(`${A}/classes/${s.cls.id}`).set(kid.auth).send({ name: 'x' })).status).toBe(403)
    expect((await t.http().post(`${A}/classes/${s.cls.id}/join-code`).set(kid.auth)).status).toBe(403)
    expect((await t.http().get(`${A}/classes/does-not-exist`).set(s.teacher.auth)).status).toBe(404)
  })

  test('the roster lists enrolled students, pages with a cursor bound to the caller', async () => {
    const s = await school(t)
    for (const n of ['ana', 'ben', 'cyd']) await student(t, n, s.cls.joinCode)
    const p1 = await t.http().get(`${A}/classes/${s.cls.id}/students?limit=2`).set(s.teacher.auth)
    expect(p1.body.items).toHaveLength(2)
    expect(p1.body.nextCursor).toBeTruthy()
    const p2 = await t.http().get(`${A}/classes/${s.cls.id}/students?limit=2&cursor=${encodeURIComponent(p1.body.nextCursor)}`).set(s.teacher.auth)
    expect(p2.body.items).toHaveLength(1)
    expect(p2.body.nextCursor).toBeNull()
    const names = [...p1.body.items, ...p2.body.items].map((u: { username: string }) => u.username).sort()
    expect(names).toEqual(['ana', 'ben', 'cyd'])
    // Someone else's cursor (or a tampered one) is refused.
    const admin = await register(t, 'adm', 'teacher')
    await t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login: 'adm', role: 'admin' })
    expect((await t.http().get(`${A}/classes/${s.cls.id}/students?cursor=${encodeURIComponent(p1.body.nextCursor)}`).set(admin.auth)).status).toBe(400)
  })

  test('possible duplicates are reported, not created, unless the teacher confirms', async () => {
    const s = await school(t)
    await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Keza' }] })
    const again = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'keza' }] })
    expect(again.body.created).toHaveLength(0)
    expect(again.body.possibleDuplicates).toHaveLength(1)
    const confirmed = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'keza' }], confirmDuplicates: true })
    expect(confirmed.body.created).toHaveLength(1)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id } })).toBe(2)
  })

  test('a removed student loses the class but keeps their account; leaving is the same', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const kid2 = await student(t, 'kid2', s.cls.joinCode)
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/students/${kid.id}`).set(s.teacher.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/classes/${s.cls.id}`).set(kid.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/users/me`).set(kid.auth)).status).toBe(200)
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(kid2.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/classes/${s.cls.id}`).set(kid2.auth)).status).toBe(404)
    const outsider = await register(t, 'outsider')
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(outsider.auth)).status).toBe(404)
  })

  test('co-teachers must be teachers of the same organization', async () => {
    const s = await school(t)
    const other = await school(t, 'otto')
    expect((await t.http().post(`${A}/classes/${s.cls.id}/teachers`).set(s.teacher.auth).send({ userId: other.teacher.id })).status).toBe(422)
    await t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login: 'otto', role: 'teacher' })
    expect((await t.http().post(`${A}/classes/${s.cls.id}/teachers`).set(s.teacher.auth).send({ userId: other.teacher.id })).status).toBe(204)
    expect((await t.http().get(`${A}/classes/${s.cls.id}/students`).set(other.teacher.auth)).status).toBe(200)
  })
})
