import { JwtService } from '@nestjs/jwt'
import { account, PASSWORD, register, school, testApp, wipe, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'

describe('sign-in with a password', () => {
  test('register by username (no email) and sign in; the password is never stored in clear', async () => {
    const r = await t.http().post(`${A}/auth/register`).send({ displayName: 'Keza', username: 'keza', password: PASSWORD, role: 'student' })
    expect(r.status).toBe(201)
    expect(r.body.user).toMatchObject({ displayName: 'Keza', username: 'keza', role: 'student' })
    expect(r.body.accessToken).toBeTruthy()
    expect(r.body.refreshToken).toBeUndefined() // the refresh token travels only in the HttpOnly cookie
    expect(String(r.headers['set-cookie'])).toMatch(/edubot_refresh=.*HttpOnly/i)
    const cred = await t.prisma.credential.findFirstOrThrow({ where: { userId: r.body.user.id } })
    expect(cred.hash).toMatch(/^\$argon2id\$/)
    expect(cred.hash).not.toContain(PASSWORD)
    const login = await t.http().post(`${A}/auth/login`).send({ login: 'KEZA', password: PASSWORD })
    expect(login.status).toBe(200)
  })

  test('email sign-in works too', async () => {
    await t.http().post(`${A}/auth/register`).send({ displayName: 'Ms T', email: 'Teacher@School.test', password: PASSWORD, role: 'teacher' })
    expect((await t.http().post(`${A}/auth/login`).send({ login: 'teacher@school.test', password: PASSWORD })).status).toBe(200)
  })

  test('a wrong password, or an unknown name, gives the same answer', async () => {
    await register(t, 'amani')
    const wrong = await t.http().post(`${A}/auth/login`).send({ login: 'amani', password: 'not the password' })
    const unknown = await t.http().post(`${A}/auth/login`).send({ login: 'nobody', password: 'whatever whatever' })
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(wrong.body.error.message).toBe(unknown.body.error.message)
  })

  test('repeated wrong passwords lock the account for a while', async () => {
    await register(t, 'lockme')
    for (let i = 0; i < 5; i++) await t.http().post(`${A}/auth/login`).send({ login: 'lockme', password: 'wrong wrong wrong' })
    expect((await t.http().post(`${A}/auth/login`).send({ login: 'lockme', password: PASSWORD })).status).toBe(401)
  })

  test('sign-in attempts from one address are rate limited', async () => {
    const before = process.env.RATE_LIMIT_SCALE
    process.env.RATE_LIMIT_SCALE = '1'
    try {
      const codes: number[] = []
      for (let i = 0; i < 11; i++) codes.push((await t.http().post(`${A}/auth/login`).send({ login: 'nobody', password: 'whatever whatever' })).status)
      expect(codes).toContain(429)
      const r = await t.http().post(`${A}/auth/login`).send({ login: 'nobody', password: 'whatever whatever' })
      expect(r.status).toBe(429)
      expect(r.body.error.code).toBe('rate_limited')
    } finally {
      process.env.RATE_LIMIT_SCALE = before
    }
  })

  test('the same username or email cannot be registered twice', async () => {
    await register(t, 'dup')
    const r = await t.http().post(`${A}/auth/register`).send({ displayName: 'x', username: 'dup', password: PASSWORD, role: 'student' })
    expect(r.status).toBe(409)
  })

  test('concurrent duplicate registrations are a conflict, not an internal error', async () => {
    const payload = { displayName: 'Racing account', username: 'racing', password: PASSWORD, role: 'student' }
    const responses = await Promise.all([
      t.http().post(`${A}/auth/register`).send(payload),
      t.http().post(`${A}/auth/register`).send(payload),
    ])
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409])
    expect(responses.find((r) => r.status === 409)?.body.error.code).toBe('already_exists')
    expect(await t.prisma.user.count({ where: { username: 'racing' } })).toBe(1)
  })

  test('a transaction failure after account inserts rolls back user, credential, and session', async () => {
    const transact = t.prisma.$transaction.bind(t.prisma)
    const spy = jest.spyOn(t.prisma, '$transaction').mockImplementationOnce(((callback: any, options?: any) =>
      transact(async (tx) => {
        await callback(tx)
        throw new Error('simulated commit failure')
      }, options)) as any)
    try {
      const r = await t.http().post(`${A}/auth/register`).send({ displayName: 'Rollback', username: 'rollback', password: PASSWORD, role: 'student' })
      expect(r.status).toBe(500)
      expect(r.body.error).toMatchObject({ code: 'internal', message: 'Something went wrong on our side. Please try again.' })
      expect(await t.prisma.user.count({ where: { username: 'rollback' } })).toBe(0)
      expect(await t.prisma.credential.count()).toBe(0)
      expect(await t.prisma.session.count()).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  test('a body cannot choose a role the endpoint does not offer, or smuggle fields', async () => {
    const admin = await t.http().post(`${A}/auth/register`).send({ displayName: 'x', username: 'evil', password: PASSWORD, role: 'platform_admin' })
    expect(admin.status).toBe(400)
    const extra = await t.http().post(`${A}/auth/register`).send({ displayName: 'x', username: 'evil2', password: PASSWORD, role: 'student', id: 'user_chosen' })
    expect(extra.status).toBe(400)
  })
})

describe('tokens and sessions', () => {
  test('every route needs a token; an expired one is refused', async () => {
    expect((await t.http().get(`${A}/users/me`)).status).toBe(401)
    const a = await register(t, 'ada')
    const session = await t.prisma.session.findFirstOrThrow({ where: { userId: a.id } })
    const expired = await new JwtService({ secret: process.env.JWT_ACCESS_SECRET }).signAsync({ sub: a.id, sid: session.id }, { expiresIn: -10 })
    const r = await t.http().get(`${A}/users/me`).set({ Authorization: `Bearer ${expired}` })
    expect(r.status).toBe(401)
    expect(r.body.error.code).toBe('token_expired')
    const forged = await new JwtService({ secret: 'x'.repeat(40) }).signAsync({ sub: a.id, sid: session.id })
    expect((await t.http().get(`${A}/users/me`).set({ Authorization: `Bearer ${forged}` })).status).toBe(401)
  })

  test('refresh gives a new access token and rotates the refresh token; an old one revokes the family', async () => {
    const a = await register(t, 'ada')
    const r1 = await t.http().post(`${A}/auth/refresh`).set('Cookie', a.cookie)
    expect(r1.status).toBe(200)
    const a2 = account(r1)
    expect(a2.cookie).not.toBe(a.cookie)
    expect((await t.http().get(`${A}/users/me`).set(a2.auth)).status).toBe(200)
    // The first refresh token is used again: treated as stolen, every session of this sign-in ends.
    expect((await t.http().post(`${A}/auth/refresh`).set('Cookie', a.cookie)).status).toBe(401)
    expect((await t.http().post(`${A}/auth/refresh`).set('Cookie', a2.cookie)).status).toBe(401)
    expect((await t.http().get(`${A}/users/me`).set(a2.auth)).status).toBe(401)
  })

  test('logout ends the session: the access token and the refresh token stop working', async () => {
    const a = await register(t, 'ada')
    expect((await t.http().post(`${A}/auth/logout`).set(a.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/users/me`).set(a.auth)).status).toBe(401)
    expect((await t.http().post(`${A}/auth/refresh`).set('Cookie', a.cookie)).status).toBe(401)
  })

  test('/users/me is always the caller; the role cannot be changed there', async () => {
    const a = await register(t, 'ada')
    const b = await register(t, 'bob')
    expect((await t.http().get(`${A}/users/me`).set(a.auth)).body.username).toBe('ada')
    expect((await t.http().get(`${A}/users/me`).set(b.auth)).body.username).toBe('bob')
    expect((await t.http().patch(`${A}/users/me`).set(a.auth).send({ role: 'platform_admin' })).status).toBe(400)
    const ok = await t.http().patch(`${A}/users/me`).set(a.auth).send({ displayName: 'Ada L.', timeZone: 'Africa/Kigali' })
    expect(ok.body).toMatchObject({ displayName: 'Ada L.', role: 'student' })
  })
})

describe('classroom sign-in (teacher-created learners, ADR-018)', () => {
  async function classroom() {
    const s = await school(t)
    const teacherSession = await t.prisma.session.findFirst({ where: { userId: s.teacher.id } })
    expect(teacherSession).not.toBeNull()
    const me = await t.http().get(`${A}/users/me`).set(s.teacher.auth)
    expect([me.status, me.body]).toEqual([200, expect.any(Object)])
    expect(s.cls).toHaveProperty('id')
    expect(s.cls.joinCode).toEqual(expect.any(String))
    const created = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Keza M' }, { displayName: 'Amani' }] })
    expect(created.status).toBe(201)
    const settings = await t.http().patch(`${A}/classes/${s.cls.id}`).set(s.teacher.auth).send({ classroomSignInEnabled: true })
    expect(settings.status).toBe(200)
    return { ...s, learners: created.body.created as { user: { id: string; username: string; displayName: string }; oneTimeCredential: string }[] }
  }

  test('a teacher creates learners without email; each gets a stable id, a unique username and a PIN', async () => {
    const c = await classroom()
    expect(c.learners).toHaveLength(2)
    const [keza] = c.learners
    expect(keza.user.username).toMatch(/^kezam\.[0-9a-f]{4}$/)
    expect(keza.oneTimeCredential).toMatch(/^\d{6}$/)
    const u = await t.prisma.user.findUniqueOrThrow({ where: { id: keza.user.id } })
    expect(u.email).toBeNull()
    expect(u.managedByOrganizationId).toBe(c.org.id)
  })

  test('class code + pick your name + PIN signs the learner in', async () => {
    const c = await classroom()
    const picker = await t.http().get(`${A}/auth/class-lookup/${c.cls.joinCode}`)
    expect(picker.status).toBe(200)
    expect(picker.body.learners.map((l: { displayName: string }) => l.displayName).sort()).toEqual(['Amani', 'Keza M'])
    expect(JSON.stringify(picker.body)).not.toMatch(/username|email|pin/i)
    const [keza] = c.learners
    const r = await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: keza.oneTimeCredential })
    expect(r.status).toBe(200)
    expect(r.body.user.id).toBe(keza.user.id)
  })

  test('wrong class code, wrong PIN, PIN for another class, and a class without classroom sign-in all fail', async () => {
    const c = await classroom()
    const [keza] = c.learners
    expect((await t.http().get(`${A}/auth/class-lookup/ZZZZZZ`)).status).toBe(404)
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: 'ZZZZZZ', userId: keza.user.id, pin: keza.oneTimeCredential })).status).toBe(401)
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: '000000' === keza.oneTimeCredential ? '111111' : '000000' })).status).toBe(401)
    const other = await school(t, 'otto')
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: other.cls.joinCode, userId: keza.user.id, pin: keza.oneTimeCredential })).status).toBe(401)
    await t.http().patch(`${A}/classes/${c.cls.id}`).set(c.teacher.auth).send({ classroomSignInEnabled: false })
    expect((await t.http().get(`${A}/auth/class-lookup/${c.cls.joinCode}`)).status).toBe(404)
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: keza.oneTimeCredential })).status).toBe(401)
  })

  test('five wrong PINs lock the learner; the teacher can reset the PIN, which ends old sessions', async () => {
    const c = await classroom()
    const [keza] = c.learners
    const session = await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: keza.oneTimeCredential })
    for (let i = 0; i < 5; i++) await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: '9999' })
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: keza.oneTimeCredential })).status).toBe(401)
    const reset = await t.http().post(`${A}/classes/${c.cls.id}/students/${keza.user.id}/credential`).set(c.teacher.auth)
    expect(reset.status).toBe(200)
    expect((await t.http().get(`${A}/users/me`).set(account(session).auth)).status).toBe(401)
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: c.cls.joinCode, userId: keza.user.id, pin: reset.body.credential })).status).toBe(200)
    const audit = await t.prisma.auditEvent.findFirst({ where: { action: 'credential.reset', entityId: keza.user.id } })
    expect(audit).toBeTruthy()
  })

  test('a whole class signing in from one school address is not blocked; PIN guessing is limited per learner and per class', async () => {
    const s = await school(t)
    const names = Array.from({ length: 14 }, (_, i) => ({ displayName: `Learner ${i + 1}` }))
    const created = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: names })
    expect(created.status).toBe(201)
    await t.http().patch(`${A}/classes/${s.cls.id}`).set(s.teacher.auth).send({ classroomSignInEnabled: true })
    const learners = created.body.created as { user: { id: string }; oneTimeCredential: string }[]
    const wrong = (pin: string) => (pin === '000000' ? '111111' : '000000')
    const before = process.env.RATE_LIMIT_SCALE
    process.env.RATE_LIMIT_SCALE = '1'
    try {
      // 14 learners on the classroom network (one address) sign in within the same minute.
      for (const l of learners) {
        const r = await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: l.user.id, pin: l.oneTimeCredential })
        expect(r.status).toBe(200)
      }
      // Guessing one learner's PIN: after 5 tries in a minute, further tries are refused before any PIN is checked.
      const target = learners[0]
      const codes: number[] = []
      for (let i = 0; i < 6; i++) codes.push((await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: target.user.id, pin: wrong(target.oneTimeCredential) })).status)
      expect(codes.slice(0, 4).every((c) => c === 401)).toBe(true)
      expect(codes[5]).toBe(429)
      // Spraying guesses across the class: the class as a whole is limited to 30 attempts a minute.
      const spray: number[] = []
      for (let i = 0; i < 20; i++) {
        const l = learners[1 + (i % 13)]
        spray.push((await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: l.user.id, pin: wrong(l.oneTimeCredential) })).status)
      }
      expect(spray).toContain(429)
      const r = await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: learners[13].user.id, pin: learners[13].oneTimeCredential })
      expect([r.status, r.body.error?.code]).toEqual([429, 'rate_limited'])
    } finally {
      process.env.RATE_LIMIT_SCALE = before
    }
  })

  test('a teacher of another organization cannot reset or even see these learners', async () => {
    const c = await classroom()
    const other = await school(t, 'otto')
    const [keza] = c.learners
    expect((await t.http().post(`${A}/classes/${c.cls.id}/students/${keza.user.id}/credential`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/classes/${c.cls.id}/students`).set(other.teacher.auth)).status).toBe(404)
  })
})
