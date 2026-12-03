// CSV encoding for report exports (Phase 5.4 WP-6; plan §10). RFC 4180 (CRLF lines, quoted fields) with spreadsheet
// formula protection: a text value that begins with =, +, -, @, a tab or a carriage return is prefixed with an
// apostrophe, so a spreadsheet shows it as text instead of running it. Numbers are written as numbers.
import type { Rate } from './reports.metrics'

export type Cell = string | number | boolean | null | undefined

/** One field. `null`/`undefined` → empty (callers write the word "unavailable" where a metric is missing). */
export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  let s = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export const csvLine = (cells: readonly Cell[]): string => cells.map(csvCell).join(',') + '\r\n'

export const UNAVAILABLE = 'unavailable'

/** A rate as a percentage with one decimal, or "unavailable" (never 0 for a missing value). */
export const percentOrUnavailable = (r: Pick<Rate, 'value'> | null | undefined): number | string =>
  r && r.value !== null ? Math.round(r.value * 1000) / 10 : UNAVAILABLE
