// Phase 6 (WP6-9) — drift guard for the duplicated rule contract (technical debt recorded in phase-6-completion-plan.md
// §18.10). The server's copy (src/contracts/combinedRules.ts) must say exactly what the client's sources say: the EduBus
// events and commands a rule may use, each command's simulator and allowed senders, the IoT sensor and actuator names,
// and the rule limits. The client files are read as text (the two applications are separate packages), so a change on
// either side that is not made on the other fails here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GOAL_ACTIONS, MAX_RULE_ACTIONS, MAX_STATE_CONDITIONS, RULE_COMMANDS, RULE_EVENTS, stateValueAllowed } from '../src/contracts/combinedRules'
import { WORLD_LIMITS, ZONE_CONDITIONS, ZONE_ID } from '../src/contracts/sharedWorld'
import { NEWEST_DEFINITION_VERSION } from '../src/contracts/content'
import { CONFIDENCE_RANGE, CONTROLLER_LIMITS, CONTROLLER_STEP_COMMANDS, SORT_LIMITS } from '../src/contracts/controllers'

const front = (p: string) => readFileSync(join(__dirname, '..', '..', 'frontend', 'src', p), 'utf8')

describe('the server\'s rule contract matches the client\'s', () => {
  const taxonomy = front('lib/edubus/taxonomy.ts')

  test('events a rule may start from: every implemented, non-system EduBus event, with its simulator', () => {
    const events = Object.fromEntries([...taxonomy.matchAll(/'([a-z]+\.[A-Za-z.]+)':\s*\{\s*source:\s*'([a-z]+)',\s*status:\s*'(implemented|planned)'/g)]
      .filter(([, , source, status]) => status === 'implemented' && source !== 'system' && source !== 'controller').map(([, name, source]) => [name, source]))
    expect(Object.keys(events).length).toBeGreaterThan(5)
    expect(RULE_EVENTS).toEqual(events)
  })

  test('commands: every implemented EduBus command, its simulator and who may send it', () => {
    const commands = Object.fromEntries([...taxonomy.matchAll(/'([a-z]+\.[A-Za-z.]+)':\s*\{\s*target:\s*'([a-z]+)',\s*status:\s*'(implemented|planned)',\s*from:\s*\[([^\]]*)\]/g)]
      .filter(([, , , status]) => status === 'implemented')
      .map(([, name, target, , from]) => [name, { target, from: [...from.matchAll(/'([a-z]+)'/g)].map((m) => m[1]) }]))
    expect(Object.keys(commands).length).toBeGreaterThan(5)
    expect(RULE_COMMANDS).toEqual(commands)
  })

  test('the limits on actions and cross-simulator conditions', () => {
    const connections = front('lib/edubus/connections.ts')
    expect(Number(/MAX_RULE_ACTIONS = (\d+)/.exec(connections)?.[1])).toBe(MAX_RULE_ACTIONS)
    expect(Number(/MAX_STATE_CONDITIONS = (\d+)/.exec(connections)?.[1])).toBe(MAX_STATE_CONDITIONS)
  })

  test('every IoT sensor and actuator the client knows can be named in a condition, and nothing else can', () => {
    const iot = front('lib/iot/types.ts')
    // From the object literal ("= {") to its closing line ("\n}").
    const block = (name: string) => { const at = iot.indexOf('= {', iot.indexOf(`export const ${name}`)); return iot.slice(at, iot.indexOf('\n}', at)) }
    const keys = (name: string) => [...block(name).matchAll(/^\s+([a-z]+):\s*\{/gm)].map((m) => m[1])
    const sensors = keys('SENSOR_INFO'), actuators = keys('ACTUATOR_INFO')
    expect(sensors.length).toBe(9)
    expect(actuators.length).toBe(7)
    for (const s of sensors) expect(stateValueAllowed(`iot:${s}`)).toBe(true)
    for (const a of actuators) expect(stateValueAllowed(`iot:${a}.on`)).toBe(true)
    expect(stateValueAllowed('iot:teleporter')).toBe(false)
    // The robot and AI values the client offers (lib/combined/validate.ts stateSourceProblem).
    const validate = front('lib/combined/validate.ts')
    expect(validate).toContain("['distance', 'light', 'obstacle'].includes(name)")
    for (const v of ['robotics:distance', 'robotics:light', 'robotics:obstacle', 'ai:prediction']) expect(stateValueAllowed(v)).toBe(true)
  })

  // Phase 7 (WP7-3): the shared world (definition version 3).
  test('the shared world: the same limits, zone conditions, id rule and version as the client', () => {
    const types = front('lib/combined/types.ts')
    const limits = /export const WORLD_LIMITS = (\{[^}]*\})/.exec(types)?.[1]
    expect(limits).toBeDefined()
    expect(Object.fromEntries([...limits!.matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]))).toEqual({ ...WORLD_LIMITS })
    expect(Number(/export const WORLD_SCHEMA_VERSION = (\d+)/.exec(types)?.[1])).toBe(NEWEST_DEFINITION_VERSION)
    // The client's zone conditions are the IoT sensors except motion and the button (validate.ts NUMERIC_CONDITIONS).
    const iot = front('lib/iot/types.ts')
    const at = iot.indexOf('= {', iot.indexOf('export const SENSOR_INFO'))
    const sensors = [...iot.slice(at, iot.indexOf('\n}', at)).matchAll(/^\s+([a-z]+):\s*\{/gm)].map((m) => m[1])
    expect([...ZONE_CONDITIONS]).toEqual(sensors.filter((s) => s !== 'motion' && s !== 'button'))
    expect(front('lib/combined/validate.ts')).toContain("SENSOR_TYPES.filter((t) => t !== 'motion' && t !== 'button')")
    expect(front('lib/combined/validate.ts')).toContain('new RegExp(`^[a-z0-9][a-z0-9-]{0,${WORLD_LIMITS.idLength - 1}}$`)')
    expect(ZONE_ID.source).toBe(`^[a-z0-9][a-z0-9-]{0,${WORLD_LIMITS.idLength - 1}}$`)
    // Phase 7 (WP7-4 finalization): the goal actions that need version 3 are the same on both sides.
    const goals = /export const GOAL_ACTIONS: readonly string\[\] = \[([^\]]*)\]/.exec(front('lib/combined/validate.ts'))?.[1]
    expect(goals).toBeDefined()
    expect([...goals!.matchAll(/'([a-zA-Z.]+)'/g)].map((m) => m[1])).toEqual([...GOAL_ACTIONS])
    // Phase 7 (WP7-5): goal controllers: the same limits, the same step commands and the same confidence range (D7-7).
    const climits = /export const CONTROLLER_LIMITS = (\{[^}]*\})/.exec(types)?.[1]
    expect(climits).toBeDefined()
    expect(Object.fromEntries([...climits!.matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]))).toEqual({ ...CONTROLLER_LIMITS })
    // Phase 7 (WP7-7, D-3): the "sort what you find" bounds are the same on both sides.
    const slimits = /export const SORT_LIMITS = (\{[^}]*\})/.exec(types)?.[1]
    expect(slimits).toBeDefined()
    expect(Object.fromEntries([...slimits!.matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]))).toEqual({ ...SORT_LIMITS })
    // Phase 7 (WP7-7, D-2): the simulated-perception events are implemented, from the right simulator, on both sides.
    expect(taxonomy).toMatch(/'robot\.object\.seen':\s*\{\s*source:\s*'robotics',\s*status:\s*'implemented'/)
    expect(taxonomy).toMatch(/'ai\.classification\.completed':\s*\{\s*source:\s*'ai',\s*status:\s*'implemented'/)
    expect([RULE_EVENTS['robot.object.seen'], RULE_EVENTS['ai.classification.completed']]).toEqual(['robotics', 'ai'])
    const csteps = /export const CONTROLLER_STEP_COMMANDS = \[([^\]]*)\]/.exec(types)?.[1]
    expect([...csteps!.matchAll(/'([a-zA-Z.]+)'/g)].map((m) => m[1])).toEqual([...CONTROLLER_STEP_COMMANDS])
    expect(Number(/confidenceMin: ([\d.]+)/.exec(types)?.[1])).toBe(CONFIDENCE_RANGE.min)
    expect(Number(/confidenceMax: ([\d.]+)/.exec(types)?.[1])).toBe(CONFIDENCE_RANGE.max)
    // Phase 7 (WP7-5, D7-6): goal-controller events have the 'controller' source and are never rule triggers, on either side.
    for (const e of ['controller.decided', 'controller.goal.changed']) {
      expect(taxonomy).toMatch(new RegExp(`'${e.replace(/\./g, '\\.')}':\\s*\\{\\s*source:\\s*'controller'`))
      expect(RULE_EVENTS[e]).toBeUndefined()
    }
    // World events are system events: never rule triggers, on either side.
    for (const e of ['world.condition.changed', 'world.robot.entered', 'world.robot.left']) {
      expect(taxonomy).toMatch(new RegExp(`'${e.replace(/\./g, '\\.')}':\\s*\\{\\s*source:\\s*'system'`))
      expect(RULE_EVENTS[e]).toBeUndefined()
    }
  })
})
