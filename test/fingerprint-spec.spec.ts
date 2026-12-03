// Phase 7 — Task A (§16.17, §18.31 of docs/architecture/phase-7-plan.md): the server's side of the project fingerprint
// specifications. PF1 (WP7-9, unchanged) and PF2 (PF1 with iot.project.topics written as a set). The test vectors are made
// by the client (frontend/src/lib/combined/projectFingerprint.ts) and checked by both suites, so the two implementations
// cannot drift apart. This suite needs no database: it reads the contract module and the fixtures only.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  asSet, canonicalJson, canonicalRunKeyText, checkHandInOutcome, fingerprintSpecOf, FINGERPRINT_SPECS, HAND_IN_OUTCOME_VERSION, HAND_IN_OUTCOME_VERSIONS,
  projectFingerprintOf,
} from '../src/contracts/runOutcome'

type Definition = Record<string, unknown>
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'fingerprint-spec.json'), 'utf8')) as {
  canonical: { name: string; value: unknown; canonical: string }[]
  sets: { name: string; list: unknown[]; canonical: string }[]
  projects: { name: string; definition: Definition; pf1: string; pf2: string; canonicalPf2: string }[]
}
const wp79 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'run-outcome.json'), 'utf8')) as {
  projects: { name: string; document: { definition: Definition }; rereadDefinition: Definition; fingerprint: string }[]
  outcomes: Record<string, unknown>[]
}
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
const front = (p: string) => readFileSync(join(__dirname, '..', '..', 'frontend', 'src', p), 'utf8')
const doc = (definition: Definition) => ({ kind: 'combined', definition })

describe('Task A: the server computes what the client computes, under each specification', () => {
  test('the shared vectors: canonical text, sets, and PF1/PF2 (and the PF2 text) of every project — exactly the client\'s values', () => {
    for (const c of vectors.canonical) expect([c.name, canonicalJson(c.value)]).toEqual([c.name, c.canonical])
    for (const s of vectors.sets) expect([s.name, canonicalJson(asSet(s.list))]).toEqual([s.name, s.canonical])
    expect(vectors.projects.length).toBeGreaterThanOrEqual(18)
    for (const p of vectors.projects) {
      expect([p.name, projectFingerprintOf(doc(p.definition), 1)]).toEqual([p.name, p.pf1])
      expect([p.name, projectFingerprintOf(doc(p.definition), 2)]).toEqual([p.name, p.pf2])
      expect([p.name, canonicalRunKeyText(p.definition, 2)]).toEqual([p.name, p.canonicalPf2])
    }
  })

  test('compatibility: PF1 is what the server always computed — the default, and the stored WP7-9 fixture values (also re-read in another key order); PF2 equals it for every fixture project', () => {
    for (const p of wp79.projects) {
      expect([p.name, projectFingerprintOf(p.document)]).toEqual([p.name, p.fingerprint])
      expect([p.name, projectFingerprintOf(p.document, 1)]).toEqual([p.name, p.fingerprint])
      expect([p.name, projectFingerprintOf({ definition: p.rereadDefinition }, 2)]).toEqual([p.name, p.fingerprint])
    }
  })

  test('the one set: topics in another order or repeated are the same PF2 and a different PF1; another set, empty or one entry are different', () => {
    const g = copy(wp79.projects.find((p) => p.name === 'smart-garden-guardian')!.document.definition) as { iot: { project: { topics: unknown } } } & Definition
    const t = (topics: unknown) => { const x = copy(g); x.iot.project.topics = topics; return doc(x) }
    expect(projectFingerprintOf(t(['b', 'a', 'a']), 2)).toBe(projectFingerprintOf(t(['a', 'b']), 2))
    expect(projectFingerprintOf(t(['b', 'a', 'a']), 1)).not.toBe(projectFingerprintOf(t(['a', 'b']), 1))
    expect(projectFingerprintOf(t(['a']), 2)).not.toBe(projectFingerprintOf(t(['a', 'b']), 2))
    expect(projectFingerprintOf(t([]), 2)).not.toBe(projectFingerprintOf(t(['a']), 2))
    // Ordered lists stay ordered under PF2 (the simulators are shown in their order; connections run in order).
    const m = copy(g) as unknown as Definition & { modules: string[] }
    m.modules.reverse()
    expect(projectFingerprintOf(doc(m), 2)).not.toBe(projectFingerprintOf(doc(g), 2))
    const c = copy(g) as unknown as Definition & { connections: unknown[] }
    c.connections.reverse()
    expect(projectFingerprintOf(doc(c), 2)).not.toBe(projectFingerprintOf(doc(g), 2))
    expect(projectFingerprintOf({ definition: [] }, 2)).toBeNull()
    expect(projectFingerprintOf(null, 2)).toBeNull()
  })

  test('outcome versions: 1 (PF1) and 2 (PF2) are accepted and name their specification; every other version is refused', () => {
    expect([...HAND_IN_OUTCOME_VERSIONS]).toEqual([1, 2])
    expect([...FINGERPRINT_SPECS]).toEqual([1, 2])
    expect(HAND_IN_OUTCOME_VERSION).toBe(2)
    expect(fingerprintSpecOf(1)).toBe(1)
    expect(fingerprintSpecOf(2)).toBe(2)
    const o = copy(wp79.outcomes[0])
    expect(o.v).toBe(1)
    expect(checkHandInOutcome(o)).toMatchObject({ ok: true })
    expect(checkHandInOutcome({ ...o, v: 2 })).toMatchObject({ ok: true })
    for (const v of [0, 3, '2', null, 1.5, undefined]) expect([v, checkHandInOutcome({ ...o, v }).ok]).toEqual([v, false])
  })

  test('the server\'s match is its OWN fingerprint under the outcome\'s specification: a PF1 value claimed as version 2 does not match a project whose PF1 and PF2 differ', () => {
    const g = copy(wp79.projects.find((p) => p.name === 'smart-garden-guardian')!.document.definition) as { iot: { project: { topics: unknown } } } & Definition
    g.iot.project.topics = ['z', 'a']
    const stored = doc(g)
    const pf1 = projectFingerprintOf(stored, 1)!, pf2 = projectFingerprintOf(stored, 2)!
    expect(pf1).not.toBe(pf2)
    // What assignments.module.ts does: matches = (claim === server fingerprint under fingerprintSpecOf(outcome.v)).
    const matches = (o: { v: 1 | 2; project: string }) => o.project === projectFingerprintOf(stored, fingerprintSpecOf(o.v))
    expect(matches({ v: 1, project: pf1 })).toBe(true)
    expect(matches({ v: 2, project: pf2 })).toBe(true)
    expect(matches({ v: 2, project: pf1 })).toBe(false)
    expect(matches({ v: 1, project: pf2 })).toBe(false)
    const source = readFileSync(join(__dirname, '..', 'src', 'assignments', 'assignments.module.ts'), 'utf8')
    expect(source).toMatch(/projectFingerprintOf\(c\.document, fingerprintSpecOf\(\(outcome as \{ v: HandInOutcomeVersion \}\)\.v\)\)/)
    expect(source).toMatch(/const matches = doc\.project === serverFingerprint/)
  })

  test('drift guard: the client\'s set rule and versions are the server\'s, word for word', () => {
    const client = front('lib/combined/projectFingerprint.ts')
    const server = readFileSync(join(__dirname, '..', 'src', 'contracts', 'runOutcome.ts'), 'utf8')
    const fn = (src: string, name: string) => new RegExp(`export function ${name}\\([\\s\\S]*?\\n\\}`).exec(src)?.[0]
    for (const name of ['asSet', 'withSetsCanonical']) {
      expect(fn(client, name)).toBeTruthy()
      expect(fn(client, name)).toBe(fn(server, name))
    }
    expect(client).toContain('export const FINGERPRINT_SPECS = [1, 2] as const')
    expect(server).toContain('export const FINGERPRINT_SPECS = [1, 2] as const')
    const contract = front('lib/studio/handInOutcome.ts')
    expect(contract).toContain('export const HAND_IN_OUTCOME_VERSIONS = [1, 2] as const')
    expect(contract).toContain('export const HAND_IN_OUTCOME_VERSION: HandInOutcomeVersion = 2')
    // §18.32: `v` is the outcome SCHEMA version; each schema version names its fingerprint specification explicitly.
    const table = 'export const OUTCOME_PROJECT_SPEC: Readonly<Record<HandInOutcomeVersion, FingerprintSpec>> = { 1: 1, 2: 2 }'
    expect(contract).toContain(table)
    expect(server).toContain(table)
    expect(server).toContain('export const fingerprintSpecOf = (v: HandInOutcomeVersion): FingerprintSpec => OUTCOME_PROJECT_SPEC[v]')
    expect(contract).toContain('export const fingerprintSpecOf = (v: HandInOutcomeVersion): FingerprintSpec => OUTCOME_PROJECT_SPEC[v]')
  })
})
