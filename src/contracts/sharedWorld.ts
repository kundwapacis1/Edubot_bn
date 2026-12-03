// Phase 7 (WP7-3, D7-3, D7-4) — the server's check of a combined project's shared world (definition version 3).
//
// Mirrors the client contract (frontend/src/lib/combined/types.ts WORLD_LIMITS, validate.ts parseSharedWorld/ZONE_ID) for
// what can be decided from the document alone. The client drops what it cannot read when READING; the server REFUSES
// such a document instead (it never strips or repairs: the document is stored exactly as received), so nothing a learner
// saved is silently reduced. Nothing is executed. The drift guard (test/contract-drift.spec.ts) keeps both sides equal.

export const WORLD_LIMITS = { zones: 6, devicesPerZone: 12, idLength: 24, nameLength: 40, toolRate: 20 } as const
/** The conditions a zone keeps (the IoT sensors except motion and the button). */
export const ZONE_CONDITIONS = ['temperature', 'humidity', 'light', 'distance', 'soil', 'gas', 'water'] as const
export const ZONE_ID = new RegExp(`^[a-z0-9][a-z0-9-]{0,${WORLD_LIMITS.idLength - 1}}$`)
const MAX_AREA = 5000

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isName = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= WORLD_LIMITS.nameLength

/** The problem with a definition's shared world, in plain words, or null. */
export function sharedWorldProblem(world: unknown): string | null {
  if (!isRec(world) || !Array.isArray(world.zones)) return 'The shared world must list its zones.'
  if (world.zones.length < 1) return 'The shared world needs at least one zone.'
  if (world.zones.length > WORLD_LIMITS.zones) return `The shared world has too many zones: at most ${WORLD_LIMITS.zones}.`
  const ids = new Set<string>()
  const placed = new Set<string>()
  for (const [i, z] of world.zones.entries()) {
    const where = `Zone ${i + 1}`
    if (!isRec(z) || typeof z.id !== 'string' || !ZONE_ID.test(z.id)) return `${where} has no valid id.`
    if (ids.has(z.id)) return `${where} needs its own id.`
    ids.add(z.id)
    if (!isName(z.name)) return `${where} needs a name of at most ${WORLD_LIMITS.nameLength} characters.`
    if (z.region !== undefined) {
      const r = z.region
      if (!isRec(r) || ![r.x, r.y, r.width, r.height].every(isNum)) return `${where} has an area that is not readable.`
      const [x, y, w, h] = [r.x, r.y, r.width, r.height] as number[]
      if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > MAX_AREA || y + h > MAX_AREA) return `${where} has an area outside the possible worlds.`
    }
    if (!isRec(z.conditions)) return `${where} does not say its starting conditions.`
    for (const [k, n] of Object.entries(z.conditions)) {
      if (!(ZONE_CONDITIONS as readonly string[]).includes(k)) return `${where} keeps a condition EduBot does not know.`
      if (!isNum(n)) return `${where} has a starting value that is not a number.`
    }
    if (!Array.isArray(z.devices)) return `${where} does not list its devices.`
    if (z.devices.length > WORLD_LIMITS.devicesPerZone) return `${where} has too many devices: at most ${WORLD_LIMITS.devicesPerZone}.`
    for (const d of z.devices) {
      if (typeof d !== 'string' || !d || d.length > 60) return `${where} lists a device without a valid id.`
      if (placed.has(d)) return `${where} lists a device that is already in another zone.`
      placed.add(d)
    }
  }
  if (world.robotTool !== undefined) {
    const t = world.robotTool
    if (!isRec(t) || !isName(t.name)) return 'The robot\'s tool needs a name.'
    if (!(ZONE_CONDITIONS as readonly unknown[]).includes(t.condition)) return 'The robot\'s tool changes a condition EduBot does not know.'
    if (!isNum(t.perSecond) || t.perSecond === 0 || Math.abs(t.perSecond) > WORLD_LIMITS.toolRate) return `The robot's tool needs a rate from -${WORLD_LIMITS.toolRate} to ${WORLD_LIMITS.toolRate} (not 0).`
    if (!isNum(t.activeFromAngle) || t.activeFromAngle < 0 || t.activeFromAngle > 180) return 'The robot\'s tool needs a servo angle from 0 to 180.'
  }
  return null
}

/** True when a definition uses a version-3 feature: a shared world, or a world rule for one zone (as the client decides). */
export function usesWorld(definition: Record<string, unknown>): boolean {
  if (definition.world !== undefined) return true
  const iot = definition.iot
  return isRec(iot) && Array.isArray(iot.world) && iot.world.some((r) => isRec(r) && r.zone !== undefined)
}

/** The problem with the world rules (drift) that name a zone, or null. */
export function zoneRulesProblem(definition: Record<string, unknown>): string | null {
  const iot = definition.iot
  if (!isRec(iot) || !Array.isArray(iot.world)) return null
  for (const r of iot.world) if (isRec(r) && r.zone !== undefined && (typeof r.zone !== 'string' || !ZONE_ID.test(r.zone))) return 'A world rule names a zone without a valid id.'
  return null
}
