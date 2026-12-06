// Safe operator diagnostics (production incident 5 December 2026): errors are logged with their Prisma code, PostgreSQL
// SQLSTATE, table/column, a fixed hint and code locations — never the message, which quotes request data.
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { Prisma } from '@prisma/client'
import { safeErrorInfo, safeErrorLabel } from '../src/common/safe-error'
import { testApp, wipe, PASSWORD, type TestApp } from './helpers'

const SECRET = 'learner.secret@example.test'
const prismaError = (code: string, meta: Record<string, unknown>, message = `\nInvalid \`prisma.user.findFirst()\` invocation:\n{ where: { email: "${SECRET}" } }\n`) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: '6.19.3', meta })

describe('safeErrorInfo', () => {
  test('a missing table: code, model, table and the fix, never the message (which quotes the email)', () => {
    const info = safeErrorInfo(prismaError('P2021', { modelName: 'User', table: 'public.User' }), { stack: true })
    expect(info).toMatchObject({ name: 'PrismaClientKnownRequestError', code: 'P2021', model: 'User', table: 'public.User' })
    expect(info.hint).toContain('prisma migrate deploy')
    expect(info.frames!.length).toBeGreaterThan(0)
    for (const f of info.frames!) expect(f).toMatch(/^at /)
    expect(JSON.stringify(info)).not.toContain(SECRET)
    expect(JSON.stringify(info)).not.toContain('Invalid')
  })

  test('a missing column and a refused permission are told apart', () => {
    expect(safeErrorInfo(prismaError('P2022', { modelName: 'User', column: 'User.timeZone' }))).toMatchObject({ code: 'P2022', column: 'User.timeZone' })
    const denied = safeErrorInfo(prismaError('P2010', { code: '42501', message: `permission denied for table "User" (${SECRET})` }))
    expect(denied).toMatchObject({ code: 'P2010', dbCode: '42501' })
    expect(JSON.stringify(denied)).not.toContain(SECRET)
    // A driver error carrying only a SQLSTATE.
    expect(safeErrorInfo(Object.assign(new Error('x'), { code: '42P01' }))).toMatchObject({ dbCode: '42P01', hint: expect.stringContaining('not migrated') })
    expect(safeErrorLabel(Object.assign(new Error('x'), { code: '42P01' }))).toBe('Error (42P01)')
  })

  test('a Prisma message starting with a blank line (the cause of the empty retention errors) still gives a label', () => {
    expect(safeErrorLabel(prismaError('P2021', {}))).toBe('PrismaClientKnownRequestError (P2021)')
    expect(safeErrorLabel(new Error('\nanything'))).toBe('Error')
  })

  test('identifiers that are not identifiers, and stack lines that are not frames, are dropped', () => {
    const err = prismaError('P2021', { modelName: `User"; DROP`, table: `a b`, target: ['email', `x' OR 1=1`] })
    err.stack = `PrismaClientKnownRequestError: ${SECRET}\n    at Object.findFirst (/app/dist/auth.js:10:5)\n    at "${SECRET}" (/x:1:1)\n    { where: { email: "${SECRET}" } }`
    const info = safeErrorInfo(err, { stack: true })
    expect(info).not.toHaveProperty('model')
    expect(info).not.toHaveProperty('table')
    expect(info.target).toEqual(['email'])
    expect(info.frames).toEqual(['at Object.findFirst (/app/dist/auth.js:10:5)'])
  })

  test('non-errors are handled', () => {
    expect(safeErrorInfo(undefined)).toEqual({ name: 'UnknownError' })
    expect(safeErrorInfo('boom')).toEqual({ name: 'UnknownError' })
  })
})

describe('a migrated database (the corrected deployment)', () => {
  let t: TestApp
  beforeAll(async () => { t = await testApp() })
  afterAll(async () => { await t.close() })
  beforeEach(async () => { await wipe(t.prisma) })

  test('/health reports the schema ready, and register then login succeed', async () => {
    expect((await t.http().get('/api/v1/health')).body).toEqual({ status: 'ok', database: 'up', schema: 'ready' })
    const reg = await t.http().post('/api/v1/auth/register').send({ displayName: 'Ada', username: 'ada', password: PASSWORD, role: 'student' })
    expect(reg.status).toBe(201)
    const login = await t.http().post('/api/v1/auth/login').send({ login: 'ada', password: PASSWORD })
    expect(login.status).toBe(200)
    expect(login.body.accessToken).toEqual(expect.any(String))
    expect(await t.prisma.session.count({ where: { userId: reg.body.user.id, revokedAt: null } })).toBe(2)
  })

  test('an unreachable database answers 503 unavailable, not a generic 500', async () => {
    const spy = jest.spyOn(t.prisma.user, 'findFirst').mockRejectedValueOnce(prismaError('P1001', {}, `Can't reach database server`) as never)
    try {
      const r = await t.http().post('/api/v1/auth/login').send({ login: 'ada', password: PASSWORD })
      expect(r.status).toBe(503)
      expect(r.body.error).toMatchObject({ code: 'unavailable' })
    } finally {
      spy.mockRestore()
    }
  })

  test('a registration that fails on the database leaves no account rows behind', async () => {
    const spy = jest.spyOn(t.prisma.user, 'findFirst').mockRejectedValueOnce(prismaError('P2021', { modelName: 'User' }) as never)
    try {
      const r = await t.http().post('/api/v1/auth/register').send({ displayName: 'Bea', username: 'bea_probe', password: PASSWORD, role: 'student' })
      expect(r.status).toBe(500)
      expect(r.body.error).toMatchObject({ code: 'internal' })
    } finally {
      spy.mockRestore()
    }
    expect([await t.prisma.user.count(), await t.prisma.credential.count(), await t.prisma.session.count()]).toEqual([0, 0, 0])
  })
})
