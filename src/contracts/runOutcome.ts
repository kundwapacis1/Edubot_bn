// Phase 7 (WP7-9, D7-8 (a), W9-3 to W9-6, §16.12 of docs/architecture/phase-7-plan.md) — the run outcome a learner may
// attach to a hand-in, as the server accepts it, and the PROJECT FINGERPRINT the server computes itself.
//
// The server's copy of the client's contract (frontend/src/lib/studio/handInOutcome.ts and
// frontend/src/lib/combined/projectFingerprint.ts); test/contract-drift.spec.ts and test/wp79-handin-outcome.spec.ts check
// that both say the same (limits, enumerations, and the same fingerprints for the same projects).
//
// The outcome is REPORTED BY THE LEARNER'S DEVICE. The server cannot re-run it. It checks the shape and the bounds, and
// whether it was made from the version handed in: it computes that version's fingerprint from its own stored copy (never
// from a client claim). A match shows correspondence to the version, not that the numbers are true.
import { CONTROLLER_LIMITS } from './controllers'
import { ZONE_ID } from './sharedWorld'

/**
 * An outcome's `v` is its SCHEMA version, as since WP7-9 (§18.19.4 of phase-7-plan.md). Task A (§16.17, §18.31, §18.32):
 * each schema version fixes, explicitly, the project fingerprint specification of its `project` (OUTCOME_PROJECT_SPEC):
 * version 1 = the WP7-9 schema, PF1; version 2 = the same fields, PF2. Both are accepted; the server computes ITS
 * fingerprint of the handed-in copy under that specification, never under another one. Any other version is refused.
 */
export const HAND_IN_OUTCOME_VERSIONS = [1, 2] as const
export type HandInOutcomeVersion = (typeof HAND_IN_OUTCOME_VERSIONS)[number]
export const HAND_IN_OUTCOME_VERSION: HandInOutcomeVersion = 2
export const HAND_IN_OUTCOME_MAX_BYTES = 16384
export const OUTCOME_LIMITS = {
  reasons: 6, reasonLength: 200, pumps: 32, goals: CONTROLLER_LIMITS.controllers, goalName: CONTROLLER_LIMITS.nameLength,
  goalId: CONTROLLER_LIMITS.idLength, seconds: 10_000_000, count: 1_000_000_000, centimetres: 1_000_000_000, seed: 2_147_483_647,
} as const
export const OUTCOME_STATUSES = ['completed', 'partial', 'failed', 'interrupted'] as const
export const OUTCOME_ENDS = ['stopped', 'restarted', 'left', 'closed'] as const
export const OUTCOME_GOAL_KINDS = ['keep', 'reach', 'sort'] as const
export const OUTCOME_GOAL_STATES = ['watching', 'waiting', 'asking', 'acting', 'fallback', 'paused', 'reached', 'failed'] as const
export const FINGERPRINT_FORMAT = /^[0-9a-f]{16}$/

// ── the project fingerprint (the client's projectFingerprint.ts) ─────────────────────────────────────────────────────

const FNV_OFFSET = 0x811c9dc5
const DJB_START = 5381
function mix(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h >>> 0
}
function djb(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0
  return h >>> 0
}
const hex = (n: number) => n.toString(16).padStart(8, '0')
/** The client's runRecord.ts `fingerprint`: FNV-1a and djb2, 16 hex characters. */
export function fingerprint(text: string): string {
  return hex(mix(FNV_OFFSET, text)) + hex(djb(DJB_START, text))
}

/** JSON text with sorted object keys (recursively); arrays keep their order; `undefined` is left out as in JSON. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined || typeof v === 'function' ? 'null' : canonicalJson(v))).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined && typeof rec[k] !== 'function').sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`
}

/**
 * The client's runKey.ts: everything a run is made from — without the brief, the scenario, the schema version and the
 * rules' labels.
 */
export function runKeyText(def: Record<string, unknown>): string {
  const { brief: _brief, scenario: _scenario, schemaVersion: _version, ...runtime } = def
  void _brief; void _scenario; void _version
  const connections = Array.isArray(runtime.connections) ? runtime.connections : []
  return JSON.stringify({ ...runtime, connections: connections.map((c) => { if (!c || typeof c !== 'object') return c; const { label: _label, ...rest } = c as Record<string, unknown>; void _label; return rest }) })
}

// ── the specifications (the client's projectFingerprint.ts; §18.31) ─────────────────────────────────────────────────
//   PF1: the canonical text of the run key; every array keeps its order (WP7-9, unchanged).
//   PF2: PF1, with `iot.project.topics` written as a set (each entry once, sorted by its canonical text). Nothing else.

export const FINGERPRINT_SPECS = [1, 2] as const
export type FingerprintSpec = (typeof FINGERPRINT_SPECS)[number]
/** Schema version → the fingerprint specification of its `project` (explicit; the two kinds of version are not the same thing). */
export const OUTCOME_PROJECT_SPEC: Readonly<Record<HandInOutcomeVersion, FingerprintSpec>> = { 1: 1, 2: 2 }
/** The fingerprint specification of a supported outcome schema version. */
export const fingerprintSpecOf = (v: HandInOutcomeVersion): FingerprintSpec => OUTCOME_PROJECT_SPEC[v]

/** A collection whose order and repetition carry no meaning: each entry once, sorted by its canonical text. */
export function asSet(list: readonly unknown[]): unknown[] {
  const byText = new Map<string, unknown>()
  for (const v of list) byText.set(canonicalJson(v === undefined || typeof v === 'function' ? null : v), v)
  return [...byText.keys()].sort().map((k) => byText.get(k))
}

/** PF2's one set: the run key with `iot.project.topics` written as a set (when it is a list). Nothing else changes. */
export function withSetsCanonical(key: unknown): unknown {
  if (!key || typeof key !== 'object' || Array.isArray(key)) return key
  const k = key as Record<string, unknown>
  const iot = k.iot as Record<string, unknown> | undefined
  const project = iot && typeof iot === 'object' && !Array.isArray(iot) ? (iot.project as Record<string, unknown> | undefined) : undefined
  if (!project || typeof project !== 'object' || Array.isArray(project) || !Array.isArray(project.topics)) return key
  return { ...k, iot: { ...iot, project: { ...project, topics: asSet(project.topics) } } }
}

/** The canonical text a specification fingerprints, for a definition. */
export function canonicalRunKeyText(def: Record<string, unknown>, spec: FingerprintSpec): string {
  const key = JSON.parse(runKeyText(def)) as unknown
  return canonicalJson(spec === 2 ? withSetsCanonical(key) : key)
}

/**
 * The project fingerprint of a stored combined project document ({ kind: 'combined', definition, … }) under a
 * specification (PF1 when none is given: what this function always computed), or null.
 */
export function projectFingerprintOf(document: unknown, spec: FingerprintSpec = 1): string | null {
  const def = document && typeof document === 'object' ? (document as { definition?: unknown }).definition : undefined
  if (!def || typeof def !== 'object' || Array.isArray(def)) return null
  return fingerprint(canonicalRunKeyText(def as Record<string, unknown>, spec))
}

// ── the strict check (the client's checkHandInOutcome) ───────────────────────────────────────────────────────────────

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const keysOk = (o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) =>
  required.every((k) => k in o) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k))
const num = (v: unknown, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max
const int = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max
const numOrNull = (v: unknown, max: number) => v === null || num(v, max)
const intOrNull = (v: unknown, max: number) => v === null || int(v, max)
const share = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1)
const DATE = /^\d{4}-\d{2}-\d{2}$/
const realDate = (s: string) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s }
const GOAL_ID = new RegExp(`^[a-z0-9][a-z0-9-]{0,${CONTROLLER_LIMITS.idLength - 1}}$`)
const has = <T extends string>(list: readonly T[], v: unknown): v is T => list.includes(v as T)

function goalProblem(g: unknown): string | null {
  if (!isRec(g)) return 'a goal is not an object'
  const kind = g.kind
  if (!has(OUTCOME_GOAL_KINDS, kind)) return 'a goal has an unknown kind'
  const optional = kind === 'keep' ? ['inBand', 'measured', 'share'] : kind === 'sort' ? ['sort'] : []
  if (!keysOk(g, ['id', 'name', 'kind', 'state', 'decisions', 'attained'], optional)) return 'a goal has missing or unknown fields'
  if (typeof g.id !== 'string' || !GOAL_ID.test(g.id)) return 'a goal id is not valid'
  if (typeof g.name !== 'string' || !g.name.trim() || g.name.length > OUTCOME_LIMITS.goalName) return 'a goal name is not valid'
  if (!has(OUTCOME_GOAL_STATES, g.state)) return 'a goal state is not valid'
  if (!int(g.decisions, OUTCOME_LIMITS.count)) return 'a goal\'s decision count is not valid'
  if (g.attained !== null && typeof g.attained !== 'boolean') return 'a goal\'s attainment is not valid'
  if (kind === 'keep') {
    if (!('inBand' in g && 'measured' in g && 'share' in g)) return 'a keep goal needs its time in band'
    if (!num(g.inBand, OUTCOME_LIMITS.seconds) || !num(g.measured, OUTCOME_LIMITS.seconds) || !share(g.share)) return 'a keep goal\'s time in band is not valid'
  }
  if (kind === 'sort' && 'sort' in g) {
    const s = g.sort
    if (!isRec(s) || !keysOk(s, ['sorted', 'skipped', 'of']) || !int(s.sorted, 1000) || !int(s.skipped, 1000) || !int(s.of, 1000)) return 'a sort goal\'s counts are not valid'
  }
  return null
}

export type OutcomeCheck = { ok: true; sizeBytes: number } | { ok: false; status: 413 | 422; message: string }

/** Why an attachment is refused (in words), or ok with its size. */
export function checkHandInOutcome(v: unknown): OutcomeCheck {
  const bad = (message: string): OutcomeCheck => ({ ok: false, status: 422, message })
  if (!isRec(v)) return bad('The run outcome is not an object.')
  let sizeBytes: number
  try { sizeBytes = Buffer.byteLength(JSON.stringify(v), 'utf8') } catch { return bad('The run outcome cannot be read.') }
  if (sizeBytes > HAND_IN_OUTCOME_MAX_BYTES) return { ok: false, status: 413, message: `The run outcome is larger than ${HAND_IN_OUTCOME_MAX_BYTES / 1024} KB.` }
  if (!keysOk(v, ['v', 'summaryVersion', 'runDate', 'project', 'status', 'end', 'duration', 'repeat', 'metrics'])) return bad('The run outcome has missing or unknown fields.')
  if (!HAND_IN_OUTCOME_VERSIONS.includes(v.v as never)) return bad('This version of run outcome is not supported.')
  if (v.summaryVersion !== 2) return bad('Only a run saved with its outcome metrics (version 2) can be attached.')
  if (typeof v.runDate !== 'string' || !DATE.test(v.runDate) || !realDate(v.runDate)) return bad('The run date is not a date.')
  if (typeof v.project !== 'string' || !FINGERPRINT_FORMAT.test(v.project)) return bad('The project fingerprint is not valid.')
  if (!has(OUTCOME_STATUSES, v.status)) return bad('The run status is not valid.')
  if (!has(OUTCOME_ENDS, v.end)) return bad('How the run ended is not valid.')
  if (!num(v.duration, OUTCOME_LIMITS.seconds)) return bad('The run duration is not valid.')
  const r = v.repeat
  if (!isRec(r) || !keysOk(r, ['repeatable', 'reasons', 'seed', 'step', 'steps'])) return bad('The repeatability has missing or unknown fields.')
  if (typeof r.repeatable !== 'boolean') return bad('The repeatability status is not valid.')
  if (!Array.isArray(r.reasons) || r.reasons.length > OUTCOME_LIMITS.reasons || !r.reasons.every((x) => typeof x === 'string' && x.trim().length > 0 && x.length <= OUTCOME_LIMITS.reasonLength)) return bad('The repeatability reasons are not valid.')
  if (r.repeatable ? r.reasons.length !== 0 : r.reasons.length === 0) return bad('A non-repeatable run needs its reason, and a repeatable one has none.')
  if (!int(r.seed, OUTCOME_LIMITS.seed)) return bad('The seed is not valid.')
  if (r.step !== null && r.step !== 0.1) return bad('The step size is not valid.')
  if (!int(r.steps, OUTCOME_LIMITS.count)) return bad('The step count is not valid.')
  const m = v.metrics
  if (!isRec(m) || !keysOk(m, ['distanceCm', 'collisions', 'pumps', 'decisions', 'controllerCommands', 'ai', 'goals'])) return bad('The metrics have missing or unknown fields.')
  if (!numOrNull(m.distanceCm, OUTCOME_LIMITS.centimetres) || !intOrNull(m.collisions, OUTCOME_LIMITS.count)) return bad('The robot metrics are not valid.')
  if (m.pumps !== null) {
    if (!Array.isArray(m.pumps) || m.pumps.length > OUTCOME_LIMITS.pumps) return bad('The pump metrics are not valid.')
    for (const p of m.pumps) {
      if (!isRec(p) || !keysOk(p, ['pump', 'zone', 'onSeconds']) || !Number.isInteger(p.pump) || (p.pump as number) < 1 || (p.pump as number) > OUTCOME_LIMITS.pumps
        || (p.zone !== null && (typeof p.zone !== 'string' || !ZONE_ID.test(p.zone))) || !num(p.onSeconds, OUTCOME_LIMITS.seconds)) return bad('The pump metrics are not valid.')
    }
  }
  if (!intOrNull(m.decisions, OUTCOME_LIMITS.count) || !intOrNull(m.controllerCommands, OUTCOME_LIMITS.count)) return bad('The goal decision counts are not valid.')
  const ai = m.ai
  if (!isRec(ai) || !keysOk(ai, ['answers', 'min', 'mean']) || !int(ai.answers, OUTCOME_LIMITS.count) || !share(ai.min) || !share(ai.mean)
    || ((ai.answers === 0) !== (ai.min === null)) || ((ai.min === null) !== (ai.mean === null))) return bad('The AI confidence metrics are not valid.')
  if (!Array.isArray(m.goals) || m.goals.length > OUTCOME_LIMITS.goals) return bad('The goal metrics are not valid.')
  for (const g of m.goals) { const p = goalProblem(g); if (p) return bad(`The goal metrics are not valid: ${p}.`) }
  return { ok: true, sizeBytes }
}

/** What a reader of the hand-in gets: a mismatched outcome is never presented as a valid outcome of the version (W9-6). */
export function outcomeView(row: { document: unknown; matches: boolean } | null | undefined) {
  if (!row) return null
  const doc = row.document as { runDate?: string }
  return row.matches
    ? { reportedBy: 'learner-device' as const, matches: true as const, runDate: String(doc.runDate), outcome: row.document }
    : { reportedBy: 'learner-device' as const, matches: false as const, runDate: String(doc.runDate) }
}
