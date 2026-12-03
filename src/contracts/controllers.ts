// Phase 7 (WP7-5, FR7-6, D7-4) — the server's check of a combined project's goal controllers (version 3 only).
//
// Mirrors the client's reader (frontend/src/lib/combined/controllers.ts parseController, types.ts CONTROLLER_LIMITS,
// CONTROLLER_STEP_COMMANDS, CONTROLLER_DEFAULTS): what can be decided from the document alone. Controllers are data, never
// code: nothing is executed, and the document is stored exactly as received.
import { RULE_COMMANDS } from './combinedRules'

export const CONTROLLER_LIMITS = { controllers: 4, steps: 5, idLength: 24, nameLength: 40 } as const
/** Phase 7 (WP7-7, D-3): bounds of a "Sort what you find" goal (mirrors the client's SORT_LIMITS). */
export const SORT_LIMITS = { items: 10, bins: 10, nameLength: 40 } as const
export const CONTROLLER_STEP_COMMANDS: readonly string[] = ['iot.actuator.set', 'robot.goTo', 'robot.inspect', 'robot.servo', 'robot.stop']
/** D7-7 (approved provisional defaults): the AI gate's threshold range. */
export const CONFIDENCE_RANGE = { min: 0.5, max: 0.95 } as const
const ZONE_CONDITIONS = ['temperature', 'humidity', 'light', 'distance', 'soil', 'gas', 'water']
const ID = new RegExp(`^[a-z0-9][a-z0-9-]{0,${CONTROLLER_LIMITS.idLength - 1}}$`)
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function stepsProblem(v: unknown, where: string): string | null {
  if (v === undefined) return null
  if (!Array.isArray(v) || v.length > CONTROLLER_LIMITS.steps) return `${where} has too many steps: at most ${CONTROLLER_LIMITS.steps}.`
  for (const s of v) {
    if (!isRec(s) || typeof s.type !== 'string' || !CONTROLLER_STEP_COMMANDS.includes(s.type)) return `${where} uses a step a goal controller may not take.`
    if (s.target !== RULE_COMMANDS[s.type]?.target) return `${where} sends a step to the wrong part.`
    if (s.payload !== undefined && !isRec(s.payload)) return `${where} has settings that are not readable.`
  }
  return null
}

/** The problem with the goal controllers of a version-3 definition, in plain words, or null. */
export function controllersProblem(v: unknown): string | null {
  if (v === undefined) return null
  if (!Array.isArray(v)) return 'The goal controllers must be a list.'
  if (v.length > CONTROLLER_LIMITS.controllers) return `The project has too many goal controllers: at most ${CONTROLLER_LIMITS.controllers}.`
  const ids = new Set<string>()
  for (const [i, c] of v.entries()) {
    const where = `Goal controller ${i + 1}`
    if (!isRec(c) || typeof c.id !== 'string' || !ID.test(c.id)) return `${where} has no valid id.`
    if (ids.has(c.id)) return `${where} needs its own id.`
    ids.add(c.id)
    if (typeof c.name !== 'string' || !c.name.trim() || c.name.length > CONTROLLER_LIMITS.nameLength) return `${where} needs a name of 1 to ${CONTROLLER_LIMITS.nameLength} characters.`
    const g = c.goal
    if (!isRec(g)) return `${where} has no goal.`
    if (g.kind === 'keep') {
      if (!ZONE_CONDITIONS.includes(g.sensor as string)) return `${where} keeps a value EduBot does not measure.`
      if (!num(g.min) || !num(g.max) || !(g.min < g.max)) return `${where} needs a band with its lowest value below its highest.`
      if (g.direction !== 'raise' && g.direction !== 'lower') return `${where} must say whether its action raises or lowers the value.`
      if (g.zone !== undefined && (typeof g.zone !== 'string' || !ID.test(g.zone))) return `${where} names a zone that is not valid.`
      if (!Array.isArray(c.act) || c.act.length === 0) return `${where} needs at least one step to correct the value.`
    } else if (g.kind === 'reach') {
      if (typeof g.place !== 'string' || !g.place.trim() || g.place.length > 40) return `${where} must name the place to reach.`
      if (c.stop !== undefined && (!Array.isArray(c.stop) || c.stop.length > 0)) return `${where} reaches a place, so it has no stop steps.`
    } else if (g.kind === 'sort') {
      // Phase 7 (WP7-7, D-3): "Sort what you find" (simulated perception).
      const name = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && x.length <= SORT_LIMITS.nameLength
      if (!Array.isArray(g.items) || g.items.length === 0 || g.items.length > SORT_LIMITS.items || !g.items.every(name)) return `${where} must list 1 to ${SORT_LIMITS.items} objects to inspect.`
      if (new Set((g.items as string[]).map((x) => x.trim().toLowerCase())).size !== g.items.length) return `${where} lists an object twice.`
      if (!isRec(g.bins)) return `${where} must say which bin each label goes to.`
      const bins = Object.entries(g.bins)
      if (bins.length === 0 || bins.length > SORT_LIMITS.bins || !bins.every(([l, p]) => name(l) && name(p))) return `${where} must give 1 to ${SORT_LIMITS.bins} labels, each with its bin.`
      if (!num(g.minConfidence) || g.minConfidence < CONFIDENCE_RANGE.min || g.minConfidence > CONFIDENCE_RANGE.max) return `${where} needs a confidence between ${CONFIDENCE_RANGE.min} and ${CONFIDENCE_RANGE.max}.`
      if (c.gate !== undefined) return `${where} sorts what it finds, so it has no AI gate (its confidence is part of the goal).`
      if ((c.stop !== undefined && (!Array.isArray(c.stop) || c.stop.length > 0)) || (c.fallback !== undefined && (!Array.isArray(c.fallback) || c.fallback.length > 0))) return `${where} sorts what it finds, so it has no stop or fallback steps.`
      if (Array.isArray(c.act) && c.act.some((s) => isRec(s) && (s.type === 'robot.goTo' || s.type === 'robot.inspect'))) return `${where} chooses its own way to each bin, so its steps there cannot send the robot elsewhere.`
    } else return `${where} has a goal EduBot does not know.`
    if (c.gate !== undefined) {
      if (!isRec(c.gate) || typeof c.gate.answer !== 'string' || !c.gate.answer || c.gate.answer.length > 60) return `${where} asks the AI without saying which answer it needs.`
      if (!num(c.gate.minConfidence) || c.gate.minConfidence < CONFIDENCE_RANGE.min || c.gate.minConfidence > CONFIDENCE_RANGE.max) return `${where} needs a confidence between ${CONFIDENCE_RANGE.min} and ${CONFIDENCE_RANGE.max}.`
      if (c.gate.zone !== undefined && (typeof c.gate.zone !== 'string' || !ID.test(c.gate.zone))) return `${where} asks the AI about a zone that is not valid.`
    }
    const p = stepsProblem(c.act, where) ?? stepsProblem(c.stop, where) ?? stepsProblem(c.fallback, where)
    if (p) return p
  }
  return null
}

/** True when a definition carries goal controllers (a version-3 feature). */
export const usesControllers = (v: Record<string, unknown>): boolean => Array.isArray(v.controllers) ? v.controllers.length > 0 : v.controllers !== undefined
