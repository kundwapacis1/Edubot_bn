// Rate limits per route. The limit is read per request so automated tests can raise every limit with RATE_LIMIT_SCALE
// (refused in production by the configuration check) and still prove the limiter itself at scale 1.
import { Throttle } from '@nestjs/throttler'

export function rateScale(): number {
  const n = Number(process.env.RATE_LIMIT_SCALE ?? 1)
  return Number.isInteger(n) && n >= 1 ? n : 1
}

export const scaled = (limit: number) => () => limit * rateScale()

/** At most `limit` requests per `ttlMs` from one address (times RATE_LIMIT_SCALE). */
export const RateLimit = (limit: number, ttlMs: number) => Throttle({ default: { limit: scaled(limit), ttl: ttlMs } })

/**
 * Attempts per key (a learner, a class) in a sliding window, for limits that must not depend on the address: a whole
 * classroom shares one address, so classroom sign-in is limited per learner and per class (api-security.md §6).
 * Counts live in this process; v1 runs one API process. Several processes would need a shared store (documented).
 */
export class AttemptLimiter {
  private hits = new Map<string, number[]>()

  /** Records an attempt. False when `key` already made `limit` (times RATE_LIMIT_SCALE) attempts within `windowMs`. */
  take(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => at > now - windowMs)
    const allowed = recent.length < limit * rateScale()
    if (allowed) recent.push(now)
    this.hits.set(key, recent)
    if (this.hits.size > 10_000) {
      for (const [k, times] of this.hits) if (!times.some((at) => at > now - windowMs)) this.hits.delete(k)
    }
    return allowed
  }
}
