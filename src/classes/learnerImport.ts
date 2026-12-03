// Bulk learner import from CSV (phase-3-plan.md §14, Phase 3.5). Pure: parsing and validation only, no database. The
// controller validates on the server for the preview AND again for the import (a preview is never trusted), and creates
// accounts only in the import step.
//
// Template (first row is the header; column names are case-insensitive):
//   name,username
//   Keza M,
//   Amani K,amani.k
// `name` is required (1–60 characters). `username` is optional (3–30 of a–z, 0–9, . _ -); left empty, one is generated.
// No PINs or passwords are ever read from a file: every learner gets a new one-time PIN when the accounts are created.
import { USERNAME } from '../auth/auth.dto'

export const IMPORT_LIMITS = { maxBytes: 64 * 1024, maxRows: 200, maxColumns: 20, maxNameLength: 60 } as const

export const NAME_HEADERS = ['name', 'display name', 'displayname', 'learner', 'learner name', 'student', 'student name']
export const USERNAME_HEADERS = ['username', 'user name', 'login']

export type RowStatus = 'ready' | 'duplicate' | 'invalid'
export interface RowIssue { code: string; message: string }
export interface ImportRow {
  /** Line number in the file (the header is line 1). */
  line: number
  displayName: string
  username: string | null
  status: RowStatus
  issues: RowIssue[]
}
export interface ImportPreview {
  rows: ImportRow[]
  counts: { total: number; ready: number; duplicate: number; invalid: number }
}

export class ImportFileError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

/** RFC 4180 CSV: commas, double-quoted fields with "" escapes, CRLF or LF. A UTF-8 BOM is ignored. */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = 0
  const endField = () => { row.push(field); field = '' }
  const endRow = () => { endField(); rows.push(row); row = [] }
  while (i < src.length) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue }
        quoted = false; i++; continue
      }
      field += ch; i++; continue
    }
    if (ch === '"' && field === '') { quoted = true; i++; continue }
    if (ch === ',') { endField(); i++; continue }
    if (ch === '\r' && src[i + 1] === '\n') { endRow(); i += 2; continue }
    if (ch === '\n' || ch === '\r') { endRow(); i++; continue }
    field += ch; i++
  }
  if (quoted) throw new ImportFileError('csv_unclosed_quote', 'The file has a quote (") that is never closed. Check the row it starts on.')
  if (field !== '' || row.length) endRow()
  // Lines with nothing in them are not rows.
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const normName = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim()
export const nameKey = (s: string) => normName(s).toLocaleLowerCase()

/** The header and data rows of a learner file, or a file-level error (empty, too big, wrong columns, malformed). */
export function readLearnerFile(csv: unknown): { name: number; username: number | null; data: { line: number; cells: string[] }[] } {
  if (typeof csv !== 'string') throw new ImportFileError('csv_missing', 'Choose a CSV file to import.')
  if (Buffer.byteLength(csv, 'utf8') > IMPORT_LIMITS.maxBytes) throw new ImportFileError('csv_too_large', `The file is larger than ${IMPORT_LIMITS.maxBytes / 1024} KB. Split it into smaller files.`)
  if (csv.includes('\u0000')) throw new ImportFileError('csv_not_text', 'This does not look like a CSV text file.')
  const rows = parseCsv(csv)
  if (!rows.length) throw new ImportFileError('csv_empty', 'The file is empty. Use the template: a header row "name,username", then one learner per row.')
  const header = rows[0].map((h) => h.trim().toLowerCase())
  if (header.length > IMPORT_LIMITS.maxColumns) throw new ImportFileError('csv_too_many_columns', `The file has more than ${IMPORT_LIMITS.maxColumns} columns.`)
  const name = header.findIndex((h) => NAME_HEADERS.includes(h))
  if (name < 0) throw new ImportFileError('csv_no_name_column', 'The first row must name the columns, with a "name" column (for example: name,username).')
  const u = header.findIndex((h) => USERNAME_HEADERS.includes(h))
  const data = rows.slice(1).map((cells, i) => ({ line: i + 2, cells }))
  if (!data.length) throw new ImportFileError('csv_no_rows', 'The file has a header row but no learners.')
  if (data.length > IMPORT_LIMITS.maxRows) throw new ImportFileError('csv_too_many_rows', `The file has ${data.length} learners; at most ${IMPORT_LIMITS.maxRows} can be imported at once.`)
  return { name, username: u < 0 ? null : u, data }
}

/**
 * Judge every row. `inClass`: names (nameKey) of learners already enrolled in the class. `usernameTaken`: whether a
 * username already exists (asked only for usernames that are otherwise valid).
 */
export async function validateLearnerFile(csv: unknown, ctx: { inClass: ReadonlySet<string>; usernameTaken: (u: string) => Promise<boolean> }): Promise<ImportPreview> {
  const file = readLearnerFile(csv)
  const seenNames = new Map<string, number>()
  const seenUsernames = new Map<string, number>()
  const rows: ImportRow[] = []
  for (const { line, cells } of file.data) {
    const issues: RowIssue[] = []
    const rawName = cells[file.name] ?? ''
    const displayName = normName(rawName)
    const rawUser = file.username === null ? '' : (cells[file.username] ?? '').trim()
    const username = rawUser ? rawUser.toLowerCase() : null
    if (!displayName) issues.push({ code: 'name_missing', message: 'The name is empty.' })
    else if (displayName.length > IMPORT_LIMITS.maxNameLength) issues.push({ code: 'name_too_long', message: `The name is longer than ${IMPORT_LIMITS.maxNameLength} characters.` })
    else if (CONTROL.test(rawName)) issues.push({ code: 'name_invalid', message: 'The name contains characters that cannot be shown.' })
    if (username !== null && !USERNAME.test(username)) issues.push({ code: 'username_invalid', message: 'The username must be 3–30 characters: letters, numbers, dots, dashes or underscores. Leave it empty to generate one.' })
    if (displayName) {
      const first = seenNames.get(nameKey(displayName))
      if (first !== undefined) issues.push({ code: 'duplicate_in_file', message: `The same name is already on line ${first} of this file.` })
      else seenNames.set(nameKey(displayName), line)
    }
    if (username !== null && USERNAME.test(username)) {
      const first = seenUsernames.get(username)
      if (first !== undefined) issues.push({ code: 'username_duplicate_in_file', message: `The same username is already on line ${first} of this file.` })
      else {
        seenUsernames.set(username, line)
        if (await ctx.usernameTaken(username)) issues.push({ code: 'username_unavailable', message: 'This username is not available. Choose another or leave it empty to generate one.' })
      }
    }
    let status: RowStatus = issues.length ? 'invalid' : 'ready'
    if (status === 'ready' && ctx.inClass.has(nameKey(displayName))) {
      status = 'duplicate'
      issues.push({ code: 'already_in_class', message: 'A learner with this name is already in the class. They are skipped unless you choose to add them anyway.' })
    }
    rows.push({ line, displayName, username, status, issues })
  }
  const counts = { total: rows.length, ready: 0, duplicate: 0, invalid: 0 }
  for (const r of rows) counts[r.status] += 1
  return { rows, counts }
}
