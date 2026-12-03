// Project content validation (docs/architecture/project-contract.md §3–4). The content document is the client's
// SimulatorPayload: { kind: 'combined' | 'robotics' | 'iot' | 'ai', v: 1, … }. The server checks the envelope and the
// structure every kind needs, stores the document exactly as received (no silent normalization) and never executes it:
// simulations, EduBus and code generation run in the browser only.
//
// The client still re-parses everything it reads (ADR-017). Full parity with the client's deep parsers (block-by-block)
// is a planned shared-contracts package; until then these structural rules are mirrored here and tested.

import { rulesV2Problem, usesGoalActions, usesRulesV2 } from './combinedRules'
import { controllersProblem, usesControllers } from './controllers'
import { sharedWorldProblem, usesWorld, zoneRulesProblem } from './sharedWorld'

export const MAX_CONTENT_BYTES = 2 * 1024 * 1024
export const MAX_DEPTH = 64
export const CONTENT_VERSION = 1
export const CONTENT_KINDS = ['combined', 'robotics', 'iot', 'ai'] as const
export type ContentKind = (typeof CONTENT_KINDS)[number]
export const PROJECT_TYPES = ['programming', 'ai', 'robotics', 'iot', 'combined'] as const
export type ProjectTypeName = (typeof PROJECT_TYPES)[number]

const MODULES = ['web', 'ai', 'iot', 'robotics']

/** Which content kinds a project type may hold (project-contract.md §1). */
export const KINDS_FOR_TYPE: Record<ProjectTypeName, readonly ContentKind[]> = {
  programming: ['combined'],
  combined: ['combined'],
  robotics: ['robotics', 'combined'],
  iot: ['iot'],
  ai: ['ai'],
}

export type ContentCheck =
  | { ok: true; kind: ContentKind; schemaVersion: number; sizeBytes: number }
  | { ok: false; status: 413 | 422; code: 'content_too_large' | 'content_invalid'; message: string }

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function depthOf(v: unknown, limit: number): number {
  let max = 0
  const stack: [unknown, number][] = [[v, 1]]
  while (stack.length) {
    const [x, d] = stack.pop()!
    if (d > max) max = d
    if (max > limit) return max
    if (x && typeof x === 'object') for (const child of Object.values(x as object)) stack.push([child, d + 1])
  }
  return max
}

const invalid = (message: string): ContentCheck => ({ ok: false, status: 422, code: 'content_invalid', message })

function checkScripts(v: unknown, where: string): string | null {
  if (!Array.isArray(v)) return `${where} must be a list of scripts.`
  for (const script of v) {
    if (!Array.isArray(script)) return `${where} must contain scripts (lists of blocks).`
    for (const b of script) if (!isRec(b) || typeof b.id !== 'string' || !b.id) return `${where} contains a block without an id.`
  }
  return null
}

function checkPage(v: unknown): string | null {
  if (!isRec(v) || v.type !== 'root' || typeof v.id !== 'string') return 'The page must be a page tree (type "root").'
  if (v.scripts !== undefined) return checkScripts(v.scripts, 'The page scripts')
  return null
}

/**
 * The combined-project definition versions this server accepts (D6-16, D7-4): 1 (the original rules), 2 (Phase 6 WP6-4
 * rules: ordered actions `andThen` and cross-simulator conditions `also`) and 3 (Phase 7: the shared world, WP7-3; goal
 * actions robot.goTo / robot.inspect, WP7-4). A
 * newer version is refused with a message, never stored as something less.
 */
export const DEFINITION_VERSIONS = [1, 2, 3] as const
export const NEWEST_DEFINITION_VERSION = 3

function checkDefinition(v: unknown): string | null {
  if (!isRec(v)) return 'A combined project needs its definition.'
  const version = v.schemaVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return 'The project definition has no valid version.'
  if (version > NEWEST_DEFINITION_VERSION) return 'The project definition is from a newer EduBot.'
  if (!Array.isArray(v.modules) || !v.modules.every((m) => MODULES.includes(m as string))) return 'The project lists an unknown part.'
  if (!Array.isArray(v.connections)) return 'The project connections are missing.'
  for (const c of v.connections) {
    if (!isRec(c) || typeof c.id !== 'string' || !isRec(c.from) || typeof c.from.type !== 'string' || !isRec(c.to) || typeof c.to.type !== 'string' || !MODULES.includes(c.to.target as string)) {
      return 'A connection is not complete.'
    }
  }
  // Phase 7 (WP7-3): a version-1 or version-2 definition must not carry the shared world: an EduBot that reads only those
  // versions would drop it without a word. The client stamps such a project as version 3 (D7-4).
  if (version < 3 && usesWorld(v)) return 'The project uses a shared world, so it must be saved as version 3.'
  // Phase 7 (WP7-4 finalization, D7-4): the same for goal actions (go to a place, inspect a place).
  if (version < 3 && v.connections.some(usesGoalActions)) return 'The project sends the robot to places (go to, inspect), so it must be saved as version 3.'
  // Phase 7 (WP7-5, D7-4): the same for goal controllers.
  if (version < 3 && usesControllers(v)) return 'The project has goal controllers, so it must be saved as version 3.'
  if (version === 1) {
    // A version-1 definition must not carry version-2 rule features: an EduBot that reads only version 1 would drop them
    // without a word. The client stamps such a project as version 2 (D6-16); anything else is refused, not stored.
    if (v.connections.some(usesRulesV2)) return 'The project uses ordered actions or conditions on other parts, so it must be saved as version 2.'
    return null
  }
  const rules = rulesV2Problem(v.connections)
  if (rules || version === 2) return rules
  // Version 3: the rules as in version 2, and the shared world (when there is one) and the world rules for its zones.
  return (v.world !== undefined ? sharedWorldProblem(v.world) : null) ?? zoneRulesProblem(v) ?? controllersProblem(v.controllers)
}

/** Check a content document for a project type. */
export function checkContent(type: ProjectTypeName, content: unknown): ContentCheck {
  let sizeBytes: number
  try {
    sizeBytes = Buffer.byteLength(JSON.stringify(content) ?? '', 'utf8')
  } catch {
    return invalid('The project content cannot be read.')
  }
  if (sizeBytes > MAX_CONTENT_BYTES) return { ok: false, status: 413, code: 'content_too_large', message: 'The project is larger than 2 MB.' }
  if (!isRec(content)) return invalid('The project content must be a document.')
  if (depthOf(content, MAX_DEPTH) > MAX_DEPTH) return invalid('The project content is nested too deeply.')
  const kind = content.kind
  if (!CONTENT_KINDS.includes(kind as ContentKind)) return invalid('Unknown kind of project content.')
  if (typeof content.v !== 'number' || !Number.isInteger(content.v) || content.v < 1) return invalid('The project content has no version.')
  if (content.v > CONTENT_VERSION) return invalid('This project was saved by a newer EduBot.')
  if (!KINDS_FOR_TYPE[type].includes(kind as ContentKind)) return invalid(`A ${type} project cannot hold ${kind} content.`)
  let problem: string | null = null
  switch (kind as ContentKind) {
    case 'combined':
      problem = checkDefinition(content.definition) ?? (content.page !== undefined ? checkPage(content.page) : null)
      if (!problem && (type === 'programming' || type === 'combined') && content.page === undefined) problem = 'A web project needs its page.'
      break
    case 'robotics':
      problem = checkScripts(content.program, 'The robot program') ?? (!isRec(content.config) ? 'The robot settings are missing.' : typeof content.environmentId !== 'string' ? 'The robot world is missing.' : null)
      break
    case 'iot':
      problem = !isRec(content.project) || !Array.isArray(content.project.devices) ? 'The IoT devices are missing.' : checkScripts(content.program, 'The IoT program') ?? (!Array.isArray(content.widgets) ? 'The dashboard is missing.' : null)
      break
    case 'ai':
      problem = !isRec(content.program) ? 'The AI program is missing.' : !isRec(content.modelConfig) ? 'The AI model settings are missing.' : content.datasetId !== null && content.datasetId !== undefined && typeof content.datasetId !== 'string' ? 'The dataset reference is not valid.' : null
      break
  }
  return problem ? invalid(problem) : { ok: true, kind: kind as ContentKind, schemaVersion: content.v as number, sizeBytes }
}

/** Empty content for a new project of a type (used when a project is created without content). */
export function emptyContent(type: ProjectTypeName): Record<string, unknown> {
  switch (type) {
    case 'programming':
    case 'combined':
      return { kind: 'combined', v: 1, parts: {}, definition: { schemaVersion: 1, modules: ['web'], connections: [] }, page: { id: 'root', type: 'root', name: 'Page', properties: {}, styles: { desktop: {} }, events: [], children: [] } }
    case 'robotics':
      return { kind: 'robotics', v: 1, program: [], config: {}, environmentId: 'obstacle-course' }
    case 'iot':
      return { kind: 'iot', v: 1, project: { version: 1, name: 'My IoT project', devices: [], conditions: {}, mode: 'manual', feedback: true, topics: [] }, program: [], widgets: [] }
    case 'ai':
      return { kind: 'ai', v: 1, program: {}, modelConfig: {}, datasetId: null }
  }
}
