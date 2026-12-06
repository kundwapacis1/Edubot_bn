/**
 * Structured identifiers safe for operator logs. Never serialize error messages or arbitrary metadata: a Prisma message
 * quotes the query arguments (emails, usernames, tokens). Only identifiers matching strict patterns are kept, plus a
 * fixed, code-derived `hint` and the code locations of the stack (`at …` frames; never the message line above them).
 */
export interface SafeErrorInfo {
  name: string
  /** Prisma error code (P1001, P2021, …). */
  code?: string
  /** PostgreSQL SQLSTATE reported by the database (42P01, 42501, …). */
  dbCode?: string
  model?: string
  target?: string[]
  /** The table or column a schema error is about (identifiers only, optionally schema-qualified). */
  table?: string
  column?: string
  /** A fixed explanation of the code, written here: never text taken from the error. */
  hint?: string
  /** Stack frames (code locations only), when asked for. */
  frames?: string[]
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** `User`, `public.User`, `"public"."User"`, `User.email`. */
const QUALIFIED = /^"?[A-Za-z_][A-Za-z0-9_]{0,63}"?(\."?[A-Za-z_][A-Za-z0-9_]{0,63}"?){0,2}$/
const PRISMA_CODE = /^P\d{4}$/
const SQLSTATE = /^[0-9A-Z]{5}$/
const MAX_FRAMES = 8

/** Fixed descriptions of the codes an operator most needs to recognize. */
const HINTS: Record<string, string> = {
  P1000: 'database authentication failed (check the DATABASE_URL credentials)',
  P1001: 'database server cannot be reached',
  P1002: 'database server timed out',
  P1003: 'database does not exist',
  P1008: 'database operation timed out',
  P1010: 'database user was denied access',
  P1011: 'TLS connection to the database failed',
  P1017: 'database server closed the connection',
  P2002: 'unique constraint violated',
  P2010: 'raw query failed (see dbCode)',
  P2021: 'table does not exist: the database schema is not migrated (run prisma migrate deploy)',
  P2022: 'column does not exist: the database schema is behind the code (run prisma migrate deploy)',
  P2024: 'timed out waiting for a connection from the pool',
  P2028: 'transaction failed or timed out',
  P3005: 'database schema is not empty and has no migration history',
  P3009: 'a failed migration blocks further migrations',
  '42P01': 'table does not exist: the database schema is not migrated',
  '42703': 'column does not exist: the database schema is behind the code',
  '42501': 'database user lacks permission on this object',
  '3D000': 'database does not exist',
  '28P01': 'database password authentication failed',
  '53300': 'too many database connections',
  '57P01': 'database server terminated the connection',
}

/** Prisma codes meaning the database is unreachable or overloaded (temporary: the caller should retry later). */
export const DATABASE_UNAVAILABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024'])

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export function safeErrorInfo(error: unknown, opts: { stack?: boolean } = {}): SafeErrorInfo {
  if (!error || typeof error !== 'object') return { name: 'UnknownError' }
  const value = error as { name?: unknown; code?: unknown; errorCode?: unknown; meta?: unknown; stack?: unknown }
  const name = typeof value.name === 'string' && IDENTIFIER.test(value.name) ? value.name : 'Error'
  const rawCode = str(value.code) ?? str(value.errorCode)
  // Prisma codes (P2021) and PostgreSQL SQLSTATEs (42P01, e.g. from the pg driver) both arrive in `code`.
  const code = rawCode && PRISMA_CODE.test(rawCode) ? rawCode : undefined
  const meta = value.meta && typeof value.meta === 'object' ? value.meta as Record<string, unknown> : undefined
  const metaCode = str(meta?.code)
  const dbCode = [metaCode, !code ? rawCode : undefined].find((c): c is string => !!c && SQLSTATE.test(c) && !PRISMA_CODE.test(c))
  const model = str(meta?.modelName) && IDENTIFIER.test(meta!.modelName as string) ? meta!.modelName as string : undefined
  const rawTarget = Array.isArray(meta?.target) ? meta!.target as unknown[] : typeof meta?.target === 'string' ? [meta.target] : []
  const target = rawTarget.filter((item): item is string => typeof item === 'string' && IDENTIFIER.test(item)).slice(0, 6)
  const table = str(meta?.table) && QUALIFIED.test(meta!.table as string) ? meta!.table as string : undefined
  const column = str(meta?.column) && QUALIFIED.test(meta!.column as string) ? meta!.column as string : undefined
  const hint = (code && HINTS[code]) || (dbCode && HINTS[dbCode]) || undefined
  const frames = opts.stack ? stackFrames(value.stack) : []
  return {
    name, ...(code ? { code } : {}), ...(dbCode ? { dbCode } : {}), ...(model ? { model } : {}), ...(target.length ? { target } : {}),
    ...(table ? { table } : {}), ...(column ? { column } : {}), ...(hint ? { hint } : {}), ...(frames.length ? { frames } : {}),
  }
}

/**
 * The code locations of a stack: only lines that are frames (`at fn (file:line:col)`), never the message line(s) above
 * them, which can quote data. Frames are trimmed and capped; anything that does not look like a frame is dropped.
 */
function stackFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return []
  return stack.split('\n')
    .map((l) => l.trim())
    .filter((l) => FRAME.test(l) && !/['"`{}=]/.test(l))
    .slice(0, MAX_FRAMES)
}
/** `at fn (file:12:3)`, `at file:12:3`, `at async Promise.all (index 0)`, `at Array.forEach (native)`. */
const FRAME = /^at .{1,250}(:\d+:\d+\)?|\(native\)|\(index \d+\))$/

export function safeErrorLabel(error: unknown): string {
  const info = safeErrorInfo(error)
  const code = info.code ?? info.dbCode
  return `${info.name}${code ? ` (${code})` : ''}`
}
