// Phase 6 (WP6-4 rules v2; backend compatibility fix after WP6-8) — the server's check of a combined project's rules.
//
// Mirrors the client contract (frontend/src/lib/edubus/connections.ts checkConnections, taxonomy.ts, and
// lib/combined/validate.ts stateSourceModule/stateSourceProblem) for what can be decided from the document alone:
//   • events and commands are on the EduBus allowlist (implemented, not "system"), each command goes to its own simulator,
//     and the triggering simulator is allowed to send it;
//   • at most MAX_RULE_ACTIONS actions per rule (to + andThen) and MAX_STATE_CONDITIONS cross-simulator conditions;
//   • a cross-simulator condition names a value in an allowed form ("iot:soil", "iot:pump.on", "robotics:obstacle",
//     "ai:prediction") and has exactly one comparison of the right type;
//   • event conditions (when) name a field and compare with a value of an allowed type.
// What it deliberately does NOT reject: a rule whose sensor, actuator or simulator is not in the project right now. The
// client keeps such rules on purpose (D6-18: removing a simulator disables its rules; WP6-5: a rule that cannot run is
// paused) and reports them to the learner; refusing them here would make an approved learner action fail to save.
// Nothing is executed and nothing is stripped: the document is stored exactly as received.

export const MAX_RULE_ACTIONS = 5
export const MAX_STATE_CONDITIONS = 4
/** The client sets no limit on event conditions; this bound only stops abuse (the UI makes a handful). */
export const MAX_WHEN_CONDITIONS = 20
export const MAX_ID_LENGTH = 200

type Sim = 'web' | 'ai' | 'iot' | 'robotics'
const SIMS: readonly Sim[] = ['web', 'ai', 'iot', 'robotics']

/** Implemented EduBus events a rule may start from, with the simulator that sends them (taxonomy.ts EVENTS). */
export const RULE_EVENTS: Readonly<Record<string, Sim>> = {
  'iot.sensor.changed': 'iot', 'iot.device.stateChanged': 'iot', 'iot.message.received': 'iot',
  'ai.prediction.completed': 'ai', 'ai.model.completed': 'ai',
  // Phase 7 (WP7-7, D-2): simulated perception
  'ai.classification.completed': 'ai', 'robot.object.seen': 'robotics',
  'robot.sensor.changed': 'robotics', 'robot.state.changed': 'robotics', 'robot.obstacle.detected': 'robotics', 'robot.position.changed': 'robotics',
  // Phase 7 (WP7-4): the robot's goal events
  'robot.route.planned': 'robotics', 'robot.route.blocked': 'robotics', 'robot.goal.reached': 'robotics', 'robot.goal.failed': 'robotics',
  'web.button.clicked': 'web', 'web.form.submitted': 'web',
}

/** Implemented EduBus commands: their simulator, and which simulators may send them (taxonomy.ts COMMANDS). */
/** Phase 7 (WP7-5, D7-6): a goal controller may send some commands too; it is never a rule trigger. */
type Sender = Sim | 'controller'

export const RULE_COMMANDS: Readonly<Record<string, { target: Sim; from: readonly Sender[] }>> = {
  'iot.actuator.set': { target: 'iot', from: ['web', 'ai', 'robotics', 'controller'] },
  'ai.predict': { target: 'ai', from: ['web', 'iot', 'robotics', 'controller'] },
  'robot.move': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics'] },
  'robot.stop': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics', 'controller'] },
  'robot.turn': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics'] },
  'robot.setMotor': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics'] },
  'robot.servo': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics', 'controller'] },
  // Phase 7 (WP7-4, D7-5): goal-level robot commands
  'robot.goTo': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics', 'controller'] },
  'robot.inspect': { target: 'robotics', from: ['web', 'ai', 'iot', 'robotics', 'controller'] },
  'web.setText': { target: 'web', from: ['iot', 'ai', 'robotics'] },
  'web.showElement': { target: 'web', from: ['iot', 'ai', 'robotics'] },
  'web.hideElement': { target: 'web', from: ['iot', 'ai', 'robotics'] },
  'web.updateElement': { target: 'web', from: ['iot', 'ai', 'robotics'] },
}

const IOT_SENSORS = ['temperature', 'humidity', 'light', 'motion', 'distance', 'soil', 'gas', 'water', 'button']
const IOT_ACTUATORS = ['led', 'buzzer', 'motor', 'fan', 'pump', 'servo', 'relay']
/** The value a cross-simulator condition may read (WP6-4): its form only, not whether the part exists right now. */
export function stateValueAllowed(key: string): boolean {
  const [sim, name, ...rest] = key.split(':')
  if (rest.length || !name) return false
  if (sim === 'iot') return IOT_SENSORS.includes(name) || (name.endsWith('.on') && IOT_ACTUATORS.includes(name.slice(0, -3)))
  if (sim === 'robotics') return ['distance', 'light', 'obstacle'].includes(name)
  if (sim === 'ai') return name === 'prediction'
  return false
}

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isScalar = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v)

function actionProblem(a: unknown, source: Sim | undefined, n: number, where: string): string | null {
  const which = `${where}, action ${n}`
  if (!isRec(a) || typeof a.type !== 'string' || typeof a.target !== 'string') return `${which} is not complete.`
  if (!SIMS.includes(a.target as Sim)) return `${which} names an unknown part.`
  const cmd = RULE_COMMANDS[a.type]
  if (!cmd) return `${which} uses a command EduBot does not know.`
  if (cmd.target !== a.target) return `${which} sends a command to the wrong part.`
  if (source && !cmd.from.includes(source)) return `${which} is a command its trigger may not send.`
  if (a.payload !== undefined && !isRec(a.payload)) return `${which} has settings that are not readable.`
  return null
}

function whenProblem(w: unknown, where: string): string | null {
  if (!isRec(w) || typeof w.field !== 'string' || !w.field) return `${where} has a condition without a field.`
  if (w.equals !== undefined && !isScalar(w.equals)) return `${where} has a condition with an unreadable value.`
  if ((w.above !== undefined && !isNum(w.above)) || (w.below !== undefined && !isNum(w.below))) return `${where}: "above" and "below" need a number.`
  return null
}

function alsoProblem(s: unknown, where: string): string | null {
  if (!isRec(s) || typeof s.value !== 'string' || !s.value) return `${where} has a condition on another part that does not say which value to look at.`
  if (!stateValueAllowed(s.value)) return `${where} checks a value EduBot does not know.`
  const ops = [s.equals, s.above, s.below].filter((x) => x !== undefined).length
  if (ops !== 1) return `${where} has a condition on another part that needs exactly one comparison.`
  if (s.equals !== undefined && !isScalar(s.equals)) return `${where} has a condition with an unreadable value.`
  if ((s.above !== undefined && !isNum(s.above)) || (s.below !== undefined && !isNum(s.below))) return `${where}: "above" and "below" need a number.`
  return null
}

/**
 * The problem with the rules of a version-2 definition, in plain words, or null. (Version-1 definitions keep the
 * original, shape-only rule check, so nothing stored before Phase 6 can start failing.)
 */
export function rulesV2Problem(connections: unknown[]): string | null {
  const ids = new Set<string>()
  for (const [i, c] of connections.entries()) {
    const where = `Rule ${i + 1}`
    if (!isRec(c) || typeof c.id !== 'string' || !c.id || c.id.length > MAX_ID_LENGTH) return `${where} is not complete.`
    if (ids.has(c.id)) return `${where} needs its own id.`
    ids.add(c.id)
    if (!isRec(c.from) || typeof c.from.type !== 'string') return `${where} does not say what starts it.`
    const source = RULE_EVENTS[c.from.type]
    if (!source) return `${where} starts from a message EduBot does not know.`
    if (c.from.source !== undefined && c.from.source !== source) return `${where} names the wrong part for its trigger.`
    if (c.from.where !== undefined && !isRec(c.from.where)) return `${where} has an unreadable trigger filter.`
    if (c.when !== undefined) {
      const list = Array.isArray(c.when) ? c.when : [c.when]
      if (list.length > MAX_WHEN_CONDITIONS) return `${where} has too many conditions.`
      for (const w of list) { const p = whenProblem(w, where); if (p) return p }
    }
    if (c.andThen !== undefined && !Array.isArray(c.andThen)) return `${where} has its further actions in the wrong form.`
    const actions = [c.to, ...((c.andThen as unknown[] | undefined) ?? [])]
    if (actions.length > MAX_RULE_ACTIONS) return `${where} has too many actions: at most ${MAX_RULE_ACTIONS}.`
    for (const [n, a] of actions.entries()) { const p = actionProblem(a, source, n + 1, where); if (p) return p }
    if (c.also !== undefined) {
      if (!Array.isArray(c.also)) return `${where} has its conditions on other parts in the wrong form.`
      if (c.also.length > MAX_STATE_CONDITIONS) return `${where} has too many conditions on other parts: at most ${MAX_STATE_CONDITIONS}.`
      for (const s of c.also) { const p = alsoProblem(s, where); if (p) return p }
    }
  }
  return null
}

/**
 * Phase 7 (WP7-4 finalization, D7-4): the rule actions that need version 3 (an EduBot that reads only versions 1 and 2 does
 * not know them). The client's copy is GOAL_ACTIONS in lib/combined/validate.ts (checked by the drift guard).
 */
export const GOAL_ACTIONS: readonly string[] = ['robot.goTo', 'robot.inspect']

/** True when a rule carries a goal action (robot.goTo, robot.inspect) in any of its actions. */
export function usesGoalActions(c: unknown): boolean {
  if (!isRec(c)) return false
  const actions = [c.to, ...(Array.isArray(c.andThen) ? c.andThen : [])]
  return actions.some((a) => isRec(a) && typeof a.type === 'string' && GOAL_ACTIONS.includes(a.type))
}

/** True when a rule carries a version-2 feature (non-empty `andThen` or `also`), as the client decides (D6-16). */
export function usesRulesV2(c: unknown): boolean {
  return isRec(c) && ((Array.isArray(c.andThen) && c.andThen.length > 0) || (Array.isArray(c.also) && c.also.length > 0))
}
