// Schema readiness: the database answering `SELECT 1` does not mean the application's tables are there. A deployment
// whose migrations were never applied (or that points at another database or schema) reaches the database, passes a
// plain liveness check, and then fails every sign-in and every retention run. This check names that state at start-up
// and in /health, instead of leaving it to surface as anonymous 500s.
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common'
import { PrismaService } from '../prisma/prisma.service'
import { safeErrorInfo } from '../common/safe-error'

/** Tables sign-in, registration, auditing and retention cannot work without (all created by the migrations). */
export const REQUIRED_TABLES = [
  '_prisma_migrations', 'User', 'Credential', 'Session', 'AuditEvent', 'Organization', 'ClassRoom', 'Enrollment',
  'SyncChange', 'SyncOperation', 'SyncFeedState', 'IdempotencyKey',
] as const

export interface SchemaReport {
  ready: boolean
  /** The schema the connection resolves unqualified table names in (from the DATABASE_URL `schema` parameter). */
  schema: string | null
  /** Required tables not present in that schema. */
  missing: string[]
  /** Required tables present but not readable and writable by the connecting role. */
  noAccess: string[]
  /** Migrations started but neither finished nor rolled back (they block `prisma migrate deploy`). */
  unfinishedMigrations: string[]
  /** Set when the check itself could not run (the database is unreachable). */
  error?: ReturnType<typeof safeErrorInfo>
}

@Injectable()
export class SchemaCheck implements OnApplicationBootstrap {
  private readonly log = new Logger('Schema')

  constructor(private readonly prisma: PrismaService) {}

  /** Checked once at start-up so a deployment over an unmigrated database says so in its first log lines. */
  async onApplicationBootstrap(): Promise<void> {
    const r = await this.check()
    if (r.ready) this.log.log(JSON.stringify({ event: 'database.schema_ready', schema: r.schema }))
    else this.log.error(JSON.stringify({ event: 'database.schema_not_ready', ...r, action: 'apply the migrations to this database with `npx prisma migrate deploy` (see the deployment steps), then restart' }))
  }

  async check(tables: readonly string[] = REQUIRED_TABLES): Promise<SchemaReport> {
    try {
      const [{ schema }] = await this.prisma.$queryRaw<{ schema: string | null }[]>`SELECT current_schema() AS schema`
      const found = await this.prisma.$queryRaw<{ name: string; access: boolean }[]>`
        SELECT c.relname AS name, has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS access
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname = ANY(${[...tables]}::text[])`
      const present = new Map(found.map((f) => [f.name, f.access]))
      const missing = tables.filter((t) => !present.has(t))
      const noAccess = tables.filter((t) => present.get(t) === false)
      const unfinishedMigrations = present.get('_prisma_migrations')
        ? (await this.prisma.$queryRaw<{ name: string }[]>`SELECT migration_name AS name FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY started_at`).map((m) => m.name)
        : []
      return { ready: !missing.length && !noAccess.length && !unfinishedMigrations.length, schema, missing, noAccess, unfinishedMigrations }
    } catch (err) {
      return { ready: false, schema: null, missing: [], noAccess: [], unfinishedMigrations: [], error: safeErrorInfo(err) }
    }
  }
}
