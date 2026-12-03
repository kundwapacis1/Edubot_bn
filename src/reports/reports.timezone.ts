// Organization time zones for reports (Phase 5.4 WP-1, T5.4-3). Timestamps stay stored in UTC; a report period is a
// range of whole LOCAL days in the organization's IANA time zone, converted here to an exact UTC interval. DST-safe:
// a day starts at the first instant whose local date is that day, found by search, so 23- and 25-hour days and zones
// whose midnight does not exist on the change day are handled without hard-coded offsets.
//
// Limitation (documented, not fixable here): ActivityDay rows are local calendar days in each LEARNER's time zone,
// recorded by their device. They cannot be converted to the organization's time zone; participation is approximate.
import { badRequest } from '../common/errors'

const DAY = /^\d{4}-\d{2}-\d{2}$/
const HOUR = 3_600_000
export const MAX_PERIOD_DAYS = 366

let zones: Set<string> | null = null
/** A supported, canonical IANA identifier (plus `UTC`). Aliases the runtime does not list are refused. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length < 1 || tz.length > 64) return false
  zones ??= new Set([...Intl.supportedValuesOf('timeZone'), 'UTC'])
  return zones.has(tz)
}

const formats = new Map<string, Intl.DateTimeFormat>()
/** The local calendar date (`YYYY-MM-DD`) of an instant in a time zone. */
export function localDateOf(instant: number, timeZone: string): string {
  let f = formats.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23' })
    formats.set(timeZone, f)
  }
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}`
}

/** A real calendar day in `YYYY-MM-DD` form. */
export function isValidDay(day: unknown): day is string {
  if (typeof day !== 'string' || !DAY.test(day)) return false
  const [y, m, d] = day.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

const utcMidnight = (day: string) => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d) }
export const addDays = (day: string, n: number) => new Date(utcMidnight(day) + n * 24 * HOUR).toISOString().slice(0, 10)
export const daysBetween = (from: string, to: string) => Math.round((utcMidnight(to) - utcMidnight(from)) / (24 * HOUR))

/**
 * The first instant (UTC ms) whose local date in `timeZone` is `day` or later. Every real offset lies within ±14 h of UTC,
 * so the instant is between UTC midnight − 15 h and + 15 h; a binary search on milliseconds finds it exactly.
 */
export function localDayStartUtc(day: string, timeZone: string): number {
  let lo = utcMidnight(day) - 15 * HOUR // local date here is before `day`
  let hi = utcMidnight(day) + 15 * HOUR // local date here is `day` or later
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (localDateOf(mid, timeZone) >= day) hi = mid
    else lo = mid
  }
  return hi
}

export interface ReportPeriod {
  /** Inclusive local days in the organization's time zone. */
  from: string
  to: string
  timeZone: string
  /** The exact UTC interval [startUtc, endUtc) covering those local days. */
  startUtc: Date
  endUtc: Date
}

/** Validate a period of whole local days (inclusive, at most 366) and convert it to a UTC interval. 400 otherwise. */
export function parsePeriod(from: unknown, to: unknown, timeZone: string): ReportPeriod {
  if (!isValidDay(from) || !isValidDay(to)) throw badRequest('The period needs a start and an end date (YYYY-MM-DD).')
  if (!isValidTimeZone(timeZone)) throw badRequest('The organization time zone is not valid.')
  if (to < from) throw badRequest('The period ends before it starts.')
  if (daysBetween(from, to) + 1 > MAX_PERIOD_DAYS) throw badRequest(`A report period can cover at most ${MAX_PERIOD_DAYS} days.`)
  return { from, to, timeZone, startUtc: new Date(localDayStartUtc(from, timeZone)), endUtc: new Date(localDayStartUtc(addDays(to, 1), timeZone)) }
}
