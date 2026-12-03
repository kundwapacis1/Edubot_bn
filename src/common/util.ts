import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { badRequest } from './errors'

/** Unguessable ids such as "proj_3fa9…" (same shape as the client's randomId). */
export const newId = (prefix: string) => `${prefix}_${randomBytes(10).toString('hex')}`

/** Client-proposed ids (offline creation, ADR-023). */
export const CLIENT_ID_PATTERN = /^[a-z]{2,8}_[a-z0-9_]{6,64}$/

/** A request id for logs and error bodies (accepts a well-formed incoming one). */
export function requestId(req: Request & { requestId?: string }, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-request-id']
  const id = typeof incoming === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(incoming) ? incoming : newId('req')
  req.requestId = id
  res.setHeader('x-request-id', id)
  next()
}

/** Opaque, tamper-evident cursors bound to one user. */
export class Cursors {
  constructor(private readonly secret: string) {}

  encode(userId: string, value: string): string {
    const body = Buffer.from(JSON.stringify([userId, value])).toString('base64url')
    return `${body}.${this.sign(body)}`
  }

  /** The value, or null when the cursor was not issued to this user (or was altered). */
  decode(userId: string, cursor: string): string | null {
    const [body, sig] = cursor.split('.')
    if (!body || !sig) return null
    const expected = this.sign(body)
    if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
    try {
      const [owner, value] = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as [string, string]
      return owner === userId && typeof value === 'string' ? value : null
    } catch {
      return null
    }
  }

  /** For list endpoints: a bad cursor is the caller's mistake (400). */
  require(userId: string, cursor: string | undefined): string | undefined {
    if (cursor === undefined || cursor === '') return undefined
    const v = this.decode(userId, cursor)
    if (v === null) throw badRequest('That page link is not valid.')
    return v
  }

  private sign(body: string): string {
    return createHmac('sha256', this.secret).update(body).digest('base64url').slice(0, 22)
  }
}

export function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback
}

/** JSON with object keys sorted: PostgreSQL jsonb does not keep key order, so documents are compared this way. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  )
}

/** The same document, whatever the key order. */
export const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)
