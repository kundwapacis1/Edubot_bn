// Tests run against the separate `edubot_test` database of the local development cluster (npm run db:start).
// The schema is brought up to date with the real migrations, exactly as a deployment would.
import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { config } from 'dotenv'

export default async function globalSetup(): Promise<void> {
  process.env.NODE_ENV = 'test'
  config({ path: resolve(__dirname, '..', '.env.test'), override: true, quiet: true })
  const url = process.env.DATABASE_URL ?? ''
  if (!/\/[a-z_]*_test(\?|$)/.test(url)) throw new Error(`Refusing to run tests against a database that is not a *_test database: ${url}`)
  execSync('npx prisma migrate deploy', { cwd: resolve(__dirname, '..'), env: process.env, stdio: 'pipe' })
}
