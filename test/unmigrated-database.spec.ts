// Production incident regression (5 December 2026): login and register answered 500 while /health answered 200.
// The database was reachable (`SELECT 1`) but the application's tables could not be read: every table-backed request
// failed (sign-in, registration, class lookup) and every retention step failed — with an EMPTY error string, because
// the old retention code logged the first line of a Prisma message, which is always blank.
//
// This reproduces that state with a real, empty (never migrated) local *_test database and checks that it is now
// named: /health reports `schema: not_ready`, the start-up check lists the missing tables, the logs carry the Prisma
// code, the table and a fixed hint (never the message or request data), and retention failures are never blank.
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals'
import { Logger } from '@nestjs/common'
import { PrismaClient } from '@prisma/client'
import { randomBytes } from 'node:crypto'
import { testApp, type TestApp } from './helpers'
import { SchemaCheck } from '../src/health/schema-check'
import { RetentionService } from '../src/retention/retention.service'

const A = '/api/v1'
const SECRET_EMAIL = 'incident.probe@example.test'
const SECRET_PASSWORD = 'never-logged-password-123'

let t: TestApp
let admin: PrismaClient
let emptyDatabase = ''
const logged: string[] = []

beforeAll(async () => {
  // Same local server and credentials as the per-run test database; a second, EMPTY *_test database beside it.
  const base = new URL(process.env.DATABASE_URL ?? '')
  if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) {
    throw new Error('This test only runs against a local *_test database')
  }
  admin = new PrismaClient({ datasources: { db: { url: base.toString() } } })
  emptyDatabase = `edubot_unmigrated_${randomBytes(4).toString('hex')}_test`
  await admin.$executeRawUnsafe(`CREATE DATABASE "${emptyDatabase}"`)
  const empty = new URL(base.toString())
  empty.pathname = `/${emptyDatabase}`
  // Nothing has read the configuration yet in this file: the app below is built over the empty database only.
  process.env.DATABASE_URL = empty.toString()
  jest.spyOn(Logger.prototype, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
  t = await testApp()
})

afterAll(async () => {
  await t?.close()
  jest.restoreAllMocks()
  if (emptyDatabase) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${emptyDatabase}" WITH (FORCE)`)
  await admin?.$disconnect()
})

describe('an unmigrated database (the production incident)', () => {
  test('the start-up check names the state: database reachable, required tables missing', async () => {
    const startup = logged.find((l) => l.includes('database.schema_not_ready'))
    expect(startup).toBeDefined()
    const report = await t.app.get(SchemaCheck).check()
    expect(report).toMatchObject({ ready: false, schema: 'public', noAccess: [], unfinishedMigrations: [] })
    expect(report.missing).toEqual(expect.arrayContaining(['_prisma_migrations', 'User', 'Credential', 'Session', 'SyncChange', 'SyncOperation', 'IdempotencyKey']))
  })

  test('/health no longer reports ok: the database is up but the schema is not ready (still HTTP 200)', async () => {
    const r = await t.http().get(`${A}/health`)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ status: 'degraded', database: 'up', schema: 'not_ready' })
    // Which tables are missing is for the server log only.
    expect(JSON.stringify(r.body)).not.toContain('User')
  })

  test('login and register fail as in production, and the log names the cause without request data', async () => {
    logged.length = 0
    const login = await t.http().post(`${A}/auth/login`).send({ login: SECRET_EMAIL, password: SECRET_PASSWORD })
    const reg = await t.http().post(`${A}/auth/register`).send({ displayName: 'Probe', email: SECRET_EMAIL, password: SECRET_PASSWORD, role: 'student' })
    for (const r of [login, reg]) {
      expect(r.status).toBe(500)
      expect(r.body.error).toMatchObject({ code: 'internal' })
    }
    const all = logged.join('\n')
    // The Prisma code, the model and a fixed hint pointing at the fix…
    expect(all).toContain('"code":"P2021"')
    expect(all).toContain('"model":"User"')
    expect(all).toContain('prisma migrate deploy')
    expect(all).toContain('"route":"/api/v1/auth/login"')
    expect(all).toContain('"stage":"duplicate_lookup"')
    // …and code locations, but never the message, the email, the password or a token.
    expect(all).toMatch(/"frames":\["at /)
    expect(all).not.toContain(SECRET_EMAIL)
    expect(all).not.toContain(SECRET_PASSWORD)
    expect(all).not.toContain('Invalid `')
  })

  test('retention failures are never blank: every step reports a code, and the log carries the hint', async () => {
    logged.length = 0
    const report = await t.app.get(RetentionService).runOnce()
    expect(report.failed.map((f) => f.step)).toEqual(['syncFeed', 'syncOperations', 'idempotencyKeys'])
    for (const f of report.failed) expect(f.error).toBe('PrismaClientKnownRequestError (P2021)')
    const steps = logged.filter((l) => l.includes('retention.step_failed'))
    expect(steps).toHaveLength(3)
    for (const l of steps) expect(l).toContain('table does not exist')
  })
})
