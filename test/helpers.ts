// Test helpers: the real application (same bootstrap as main.ts) over the test database, wiped between tests.
import 'reflect-metadata'
import { resolve } from 'node:path'
import { config } from 'dotenv'
process.env.NODE_ENV = 'test'
config({ path: resolve(__dirname, '..', '.env.test'), override: true, quiet: true })
// globalSetup creates a per-Jest local *_test database so concurrent test invocations never share rows.
if (process.env.EDUBOT_JEST_DATABASE_URL) process.env.DATABASE_URL = process.env.EDUBOT_JEST_DATABASE_URL

import type { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { createApp } from '../src/bootstrap'
import { PrismaService } from '../src/prisma/prisma.service'

export interface TestApp {
  app: INestApplication
  prisma: PrismaService
  http: () => request.Agent
  close: () => Promise<void>
}

export async function testApp(): Promise<TestApp> {
  const app = await createApp({ logger: false })
  await app.init()
  const prisma = app.get(PrismaService)
  return { app, prisma, http: () => request.agent(app.getHttpServer()), close: () => app.close() }
}

/** Empty every table (the schema stays). */
export async function wipe(prisma: PrismaService): Promise<void> {
  const db = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`
  if (!db[0]?.name.endsWith('_test')) throw new Error('Refusing to wipe a database that is not a *_test database')
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
  if (tables.length) {
    const truncate = `TRUNCATE TABLE ${tables.map((t) => `"public"."${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`
    // A concurrently running local test process can hold a row lock while TRUNCATE requests an exclusive lock.
    // Retry only PostgreSQL deadlocks; all other cleanup errors still fail immediately.
    for (let attempt = 0; ; attempt++) {
      try {
        await prisma.$executeRawUnsafe(truncate)
        break
      } catch (err) {
        const value = err as { code?: unknown; meta?: { code?: unknown } }
        const deadlock = value?.code === '40P01' || value?.meta?.code === '40P01'
        if (!deadlock || attempt >= 2) throw err
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
      }
    }
  }
  const residue = await prisma.$queryRaw<{ users: bigint; credentials: bigint; sessions: bigint; syncChanges: bigint; syncOperations: bigint }[]>`
    SELECT (SELECT count(*) FROM "User") AS users, (SELECT count(*) FROM "Credential") AS credentials,
      (SELECT count(*) FROM "Session") AS sessions, (SELECT count(*) FROM "SyncChange") AS "syncChanges",
      (SELECT count(*) FROM "SyncOperation") AS "syncOperations"`
  if (residue[0] && Object.values(residue[0]).some((count) => count !== 0n)) {
    throw new Error('Test database cleanup left registration or retention rows behind')
  }
}

export interface Account {
  id: string
  token: string
  cookie: string
  auth: { Authorization: string }
}

export const PASSWORD = 'correct horse battery staple'

function cookieOf(res: request.Response): string {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined
  return (raw ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('edubot_refresh=')) ?? ''
}

export function account(res: request.Response): Account {
  return { id: res.body.user.id, token: res.body.accessToken, cookie: cookieOf(res), auth: { Authorization: `Bearer ${res.body.accessToken}` } }
}

export async function register(t: TestApp, username: string, role: 'student' | 'teacher' | 'parent' = 'student'): Promise<Account> {
  const res = await t.http().post('/api/v1/auth/register').send({ displayName: username, username, password: PASSWORD, role })
  if (res.status !== 201) throw new Error(`register ${username}: ${res.status} ${JSON.stringify(res.body)}`)
  return account(res)
}

/** A teacher with an organization and one class. */
export async function school(t: TestApp, name = 'tessa') {
  const teacher = await register(t, name, 'teacher')
  const org = (await t.http().post('/api/v1/organizations').set(teacher.auth).send({ name: `${name} school`, type: 'school' })).body
  const cls = (await t.http().post('/api/v1/classes').set(teacher.auth).send({ organizationId: org.id, name: `${name} class` })).body
  return { teacher, org, cls }
}

/** A student who joined a class with its code. */
export async function student(t: TestApp, username: string, joinCode?: string): Promise<Account> {
  const s = await register(t, username)
  if (joinCode) {
    const r = await t.http().post('/api/v1/classes/join').set(s.auth).send({ code: joinCode })
    if (r.status !== 200) throw new Error(`join: ${r.status}`)
  }
  return s
}

export const webContent = (title = 'Hello') => ({
  kind: 'combined', v: 1, parts: {},
  definition: { schemaVersion: 1, modules: ['web'], connections: [] },
  page: { id: 'root', type: 'root', name: 'Page', properties: {}, styles: { desktop: {} }, events: [], children: [{ id: 'h1', type: 'heading', name: 'Heading', properties: { text: title }, styles: { desktop: {} }, events: [] }] },
})
