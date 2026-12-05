// Isolate each Jest invocation in its own local test database. Concurrent Jest processes must never share rows.
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from 'dotenv'
import { PrismaClient } from '@prisma/client'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
process.env.NODE_ENV = 'test'
config({ path: resolve(root, '.env.test'), override: true, quiet: true })

const adminUrl = process.env.DATABASE_URL ?? ''
const url = new URL(adminUrl)
const baseDatabase = decodeURIComponent(url.pathname.slice(1))
if (!baseDatabase.endsWith('_test')) throw new Error('Refusing to run tests against a database that is not a *_test database')
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Tests require a local dedicated PostgreSQL test database')

const database = `edubot_${process.pid}_${randomBytes(4).toString('hex')}_test`
url.pathname = `/${database}`
const testUrl = url.toString()
const admin = new PrismaClient({ datasources: { db: { url: adminUrl } } })
let created = false
let exitCode = 1

try {
  await admin.$connect()
  await admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`)
  created = true
  const jest = spawnSync(process.execPath, [resolve(root, 'node_modules/jest/bin/jest.js'), '--runInBand', ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: testUrl, EDUBOT_JEST_DATABASE_URL: testUrl },
  })
  if (jest.error) throw jest.error
  exitCode = jest.status ?? 1
} finally {
  if (created) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
  await admin.$disconnect()
}

process.exitCode = exitCode
