// The test runner supplies a per-invocation local *_test database cloned from the local test configuration.
// The schema is brought up to date with the real migrations, exactly as a deployment would.
import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { config } from 'dotenv'

export default async function globalSetup(): Promise<void> {
  process.env.NODE_ENV = 'test'
  config({ path: resolve(__dirname, '..', '.env.test'), override: false, quiet: true })
  const rawUrl = process.env.DATABASE_URL ?? ''
  const url = new URL(rawUrl)
  const database = decodeURIComponent(url.pathname.slice(1))
  if (!database.endsWith('_test')) throw new Error('Refusing to run tests against a database that is not a *_test database')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Tests require a local dedicated PostgreSQL test database')
  execSync('npx prisma migrate deploy', { cwd: resolve(__dirname, '..'), env: process.env, stdio: 'pipe' })
}
