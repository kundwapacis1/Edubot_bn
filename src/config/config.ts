// Typed configuration from environment variables, validated once at start-up. No secret has a default.
import { config as loadEnv } from 'dotenv'
import { resolve } from 'node:path'

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production'
  port: number
  databaseUrl: string
  jwtAccessSecret: string
  accessTokenTtlSeconds: number
  refreshTokenTtlDays: number
  corsOrigins: string[]
  /** Multiplies every rate limit; only automated tests raise it. */
  rateLimitScale: number
  /** How often the in-process retention job runs (minutes); 0 turns the schedule off (`npm run retention` still works). */
  retentionIntervalMinutes: number
  /** Sync feed rows and push idempotency records are kept at least this long (sync-contract.md: 30 days). */
  syncRetentionDays: number
  /** REST Idempotency-Key records are kept at least this long (api-conventions.md §3: 24 hours). */
  idempotencyRetentionHours: number
}

let cached: AppConfig | null = null

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached && env === process.env) return cached
  if (env === process.env && !env.DATABASE_URL) {
    loadEnv({ path: resolve(__dirname, '..', '..', env.NODE_ENV === 'test' ? '.env.test' : '.env'), quiet: true })
  }
  const problems: string[] = []
  const need = (key: string): string => {
    const v = env[key]
    if (!v || !v.trim()) problems.push(`${key} is required`)
    return v?.trim() ?? ''
  }
  const int = (key: string, fallback: number, min: number, max: number): number => {
    const raw = env[key]
    if (raw === undefined || raw === '') return fallback
    const n = Number(raw)
    if (!Number.isInteger(n) || n < min || n > max) problems.push(`${key} must be an integer between ${min} and ${max}`)
    return n
  }
  const nodeEnv = (env.NODE_ENV ?? 'development') as AppConfig['nodeEnv']
  if (!['development', 'test', 'production'].includes(nodeEnv)) problems.push('NODE_ENV must be development, test or production')
  const databaseUrl = need('DATABASE_URL')
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push('DATABASE_URL must be a PostgreSQL URL')
  const jwtAccessSecret = need('JWT_ACCESS_SECRET')
  if (jwtAccessSecret && jwtAccessSecret.length < 32) problems.push('JWT_ACCESS_SECRET must be at least 32 characters')
  if (nodeEnv === 'production' && /change-me/.test(jwtAccessSecret)) problems.push('JWT_ACCESS_SECRET still has the example value')
  const result: AppConfig = {
    nodeEnv,
    port: int('PORT', 3000, 1, 65535),
    databaseUrl,
    jwtAccessSecret,
    accessTokenTtlSeconds: int('ACCESS_TOKEN_TTL_SECONDS', 900, 30, 86_400),
    refreshTokenTtlDays: int('REFRESH_TOKEN_TTL_DAYS', 30, 1, 365),
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    rateLimitScale: int('RATE_LIMIT_SCALE', 1, 1, 10_000),
    // Tests run the job themselves; a timer would race them. The minimums are the documented windows: never shorter.
    retentionIntervalMinutes: int('RETENTION_INTERVAL_MINUTES', nodeEnv === 'test' ? 0 : 60, 0, 10_080),
    syncRetentionDays: int('SYNC_RETENTION_DAYS', 30, 30, 3_650),
    idempotencyRetentionHours: int('IDEMPOTENCY_RETENTION_HOURS', 24, 24, 8_760),
  }
  if (nodeEnv === 'production' && result.rateLimitScale !== 1) problems.push('RATE_LIMIT_SCALE must be 1 in production')
  if (problems.length) throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`)
  if (env === process.env) cached = result
  return result
}

export const CONFIG = Symbol('CONFIG')
