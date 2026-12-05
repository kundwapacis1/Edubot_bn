// Phase 7 — Task A (§16.17, §18.31, §18.32 of docs/architecture/phase-7-plan.md): the WP7-9 hand-in over HTTP with both
// project fingerprint specifications. The outcome's `v` is its schema version; each schema version names its `project`
// specification (v 1 = PF1, v 2 = PF2). The server computes ITS fingerprint of its own stored, immutable copy under that
// specification; a claim is never proof. Runs against the temporary local test database created by the test runner.
// With TASKA_EVIDENCE set, every request and response is written there as evidence.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HAND_IN_OUTCOME_MAX_BYTES, projectFingerprintOf } from '../src/contracts/runOutcome'
import { register, school, student, testApp, wipe, type Account, type TestApp } from './helpers'

type Doc = { kind: string; v: number; definition: Record<string, unknown>; page: unknown }
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'run-outcome.json'), 'utf8')) as {
  projects: { name: string; document: Doc; fingerprint: string }[]
  outcomes: Record<string, unknown>[]
}
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

let t: TestApp
const evidence: { step: string; request: { method: string; path: string; as: string; body?: unknown }; response: { status: number; body: unknown } }[] = []
beforeAll(async () => {
  expect(process.env.DATABASE_URL ?? '').toMatch(/\/(?:edubot_test|edubot_[0-9]+_[a-f0-9]+_test)(?:\?|$)/) // a dedicated local test database
  t = await testApp()
})
afterAll(async () => {
  await t.close()
  if (process.env.TASKA_EVIDENCE) writeFileSync(process.env.TASKA_EVIDENCE, JSON.stringify(evidence, null, 1))
})
beforeEach(async () => { await wipe(t.prisma) })
const A = '/api/v1'
const brief = (body: unknown) => {
  const b = copy(body) as Record<string, any>
  if (b?.outcome && typeof b.outcome === 'object') b.outcome = { v: b.outcome.v, project: b.outcome.project, runDate: b.outcome.runDate, '…': 'status, end, duration, repeat, metrics', ...(b.outcome.padding ? { padding: `${String(b.outcome.padding).length} characters` } : {}) }
  if (b?.content) b.content = '(project document)'
  return b
}
const names = new Map<string, string>()
const known = (who: Account, name: string) => { names.set(who.id, name); return who }
async function call(step: string, who: Account | null, method: 'get' | 'post' | 'put', path: string, body?: unknown) {
  let req = t.http()[method](`${A}${path}`)
  if (who) req = req.set(who.auth)
  const res = body === undefined ? await req : await req.send(body as object)
  evidence.push({ step, request: { method: method.toUpperCase(), path: `${A}${path}`, as: who ? names.get(who.id) ?? who.id : 'anonymous (no token)', ...(body === undefined ? {} : { body: brief(body) }) }, response: { status: res.status, body: res.body } })
  return res
}
/** The Smart Garden Guardian, with topics out of order: a project whose PF1 and PF2 differ (the case that matters). */
const project = () => { const d = copy(fixture.projects.find((p) => p.name === 'smart-garden-guardian')!.document); (d.definition.iot as { project: { topics: unknown } }).project.topics = ['farm/z', 'farm/a']; return d }
type Outcome = Record<string, unknown> & { v: unknown; project: string; runDate: string }
const outcome = (v: 1 | 2, fingerprint: string, extra: Record<string, unknown> = {}): Outcome => ({ ...copy(fixture.outcomes[0]), v, project: fingerprint, ...extra }) as Outcome

async function classroom() {
  const s = await school(t)
  known(s.teacher, 'tessa (class teacher)')
  const keza = known(await student(t, 'keza', s.cls.joinCode), 'keza (learner)')
  const made = await call('create a Studio project (topics out of order)', keza, 'post', '/projects', { name: 'Garden', type: 'combined', content: project() })
  expect(made.status).toBe(201)
  // The server's own stored copy, and its fingerprints under each specification.
  const stored = (await t.prisma.projectContent.findUniqueOrThrow({ where: { projectId: made.body.id } })).document
  const pf1 = projectFingerprintOf(stored, 1)!, pf2 = projectFingerprintOf(stored, 2)!
  expect(pf1).not.toBe(pf2)
  return { ...s, keza, projectId: made.body.id as string, pf1, pf2 }
}
const row = (versionId: string) => t.prisma.submissionOutcome.findUniqueOrThrow({ where: { versionId } })

describe('Task A over HTTP: PF1 and PF2 outcomes on the real hand-in path (edubot_test)', () => {
  test('1 · a PF1 outcome (v 1) and a PF2 outcome (v 2) made from the stored version are accepted; each row holds the server\'s own fingerprint under that specification; the teacher reads it', async () => {
    const c = await classroom()
    const o1 = outcome(1, c.pf1)
    const s1 = await call('hand in with a v 1 (PF1) outcome', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: o1 })
    expect([s1.status, s1.body.outcome]).toEqual([201, { reportedBy: 'learner-device', matches: true, runDate: o1.runDate }])
    expect(await row(s1.body.versionId)).toMatchObject({ matches: true, projectFingerprint: c.pf1, document: o1 })
    const o2 = outcome(2, c.pf2)
    const s2 = await call('hand in again with a v 2 (PF2) outcome', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: o2 })
    expect([s2.status, s2.body.outcome]).toEqual([201, { reportedBy: 'learner-device', matches: true, runDate: o2.runDate }])
    expect(await row(s2.body.versionId)).toMatchObject({ matches: true, projectFingerprint: c.pf2, document: o2 })
    const read = await call('the class teacher reads the hand-in', c.teacher, 'get', `/submissions/${s2.body.id}`)
    expect([read.status, read.body.outcome]).toEqual([200, { reportedBy: 'learner-device', matches: true, runDate: o2.runDate, outcome: o2 }])
  })

  test('2 · a cross-specification claim (a PF1 value as v 2, a PF2 value as v 1) and a run of another project are marked invalid; the stored fingerprint is the server\'s, never the claim; the teacher never sees their metrics', async () => {
    const c = await classroom()
    for (const [step, o, serverFp] of [
      ['a PF1 value claimed as v 2', outcome(2, c.pf1), c.pf2],
      ['a PF2 value claimed as v 1', outcome(1, c.pf2), c.pf1],
      ['a run of another project (v 2)', outcome(2, projectFingerprintOf(fixture.projects[2].document, 2)!), c.pf2],
    ] as const) {
      const s = await call(`hand in with ${step}`, c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: o })
      expect([step, s.status, s.body.outcome?.matches]).toEqual([step, 201, false])
      const r = await row(s.body.versionId)
      expect([step, r.matches, r.projectFingerprint]).toEqual([step, false, serverFp])
      expect(r.projectFingerprint).not.toBe(o.project)
      const read = await call(`the teacher reads it (${step})`, c.teacher, 'get', `/submissions/${s.body.id}`)
      expect(read.body.outcome).toEqual({ reportedBy: 'learner-device', matches: false, runDate: o.runDate })
    }
  })

  test('3 · refused with words, and NOTHING handed in: unsupported versions, malformed fingerprints, an oversized outcome', async () => {
    const c = await classroom()
    const cases: [string, unknown, number, string][] = [
      ['version 3', outcome(2, c.pf2, { v: 3 }), 422, 'validation_failed'],
      ['version 0', outcome(2, c.pf2, { v: 0 }), 422, 'validation_failed'],
      ['version "2" (text)', outcome(2, c.pf2, { v: '2' }), 422, 'validation_failed'],
      ['version 1.5', outcome(2, c.pf2, { v: 1.5 }), 422, 'validation_failed'],
      ['a fingerprint that is not hex', outcome(2, 'XYZ'), 422, 'validation_failed'],
      ['a fingerprint in capitals', outcome(2, c.pf2.toUpperCase()), 422, 'validation_failed'],
      ['a fingerprint of 17 characters', outcome(2, `${c.pf2}0`), 422, 'validation_failed'],
      ['over 16 KB', outcome(2, c.pf2, { padding: 'p'.repeat(HAND_IN_OUTCOME_MAX_BYTES) }), 413, 'content_too_large'],
    ]
    for (const [step, o, status, code] of cases) {
      const r = await call(`refused: ${step}`, c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: o })
      expect([step, r.status, r.body.error?.code]).toEqual([step, status, code])
      expect(typeof r.body.error?.message).toBe('string')
    }
    expect(await t.prisma.submission.count()).toBe(0)
    expect(await t.prisma.submissionOutcome.count()).toBe(0)
    expect(await t.prisma.projectVersion.count({ where: { kind: 'submission' } })).toBe(0)
  })

  test('4 · an older client: a WP7-9 outcome payload (v 1, PF1) for the WP7-9 fixture project is accepted and checked under PF1, as before (one made from another project is invalid); stored and read back unchanged (a legacy outcome stays readable)', async () => {
    const s = await school(t)
    known(s.teacher, 'tessa (class teacher)')
    const keza = known(await student(t, 'keza', s.cls.joinCode), 'keza (learner)')
    const made = await call('create the WP7-9 fixture project', keza, 'post', '/projects', { name: 'Watering', type: 'combined', content: fixture.projects[0].document })
    const stored = (await t.prisma.projectContent.findUniqueOrThrow({ where: { projectId: made.body.id } })).document
    expect(projectFingerprintOf(stored, 1)).toBe(fixture.projects[0].fingerprint) // the server's PF1 = the WP7-9 value
    // The fixture outcome is a WP7-9 client's exact payload (v 1), made from a run of ANOTHER project: as it is, it is
    // correctly invalid for this version.
    const untouched = copy(fixture.outcomes[0])
    expect(untouched.v).toBe(1)
    expect(untouched.project).not.toBe(fixture.projects[0].fingerprint)
    const other = await call('an older client hands in its v 1 outcome of another project', keza, 'post', `/classes/${s.cls.id}/submissions`, { projectId: made.body.id, outcome: untouched })
    expect([other.status, other.body.outcome?.matches]).toEqual([201, false])
    // The same payload as an older client makes it for THIS project: v 1, PF1 (what WP7-9 always computed).
    const legacy = { ...copy(fixture.outcomes[0]), project: fixture.projects[0].fingerprint } as Outcome
    const sub = await call('an older client hands in its v 1 outcome of this project', keza, 'post', `/classes/${s.cls.id}/submissions`, { projectId: made.body.id, outcome: legacy })
    expect([sub.status, sub.body.outcome?.matches]).toEqual([201, true])
    expect(await row(sub.body.versionId)).toMatchObject({ matches: true, projectFingerprint: legacy.project, document: legacy })
    const read = await call('the teacher reads the legacy outcome', s.teacher, 'get', `/submissions/${sub.body.id}`)
    expect(read.body.outcome).toEqual({ reportedBy: 'learner-device', matches: true, runDate: legacy.runDate, outcome: legacy })
  })

  test('5 · authorization and isolation as before: a classmate, another school\'s teacher and a stranger get 404, nobody anonymous; a learner cannot hand in someone else\'s project; a run of one project is invalid for another', async () => {
    const c = await classroom()
    const sub = await call('keza hands in with a v 2 outcome', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: outcome(2, c.pf2) })
    const amani = known(await student(t, 'amani', c.cls.joinCode), 'amani (classmate)')
    const other = await school(t, 'otto')
    known(other.teacher, 'otto (another school\'s teacher)')
    const stranger = known(await register(t, 'stranger'), 'stranger (no class)')
    for (const [who, name] of [[amani, 'a classmate'], [other.teacher, 'another school\'s teacher'], [stranger, 'a stranger']] as const) {
      expect([name, (await call(`${name} opens the hand-in`, who, 'get', `/submissions/${sub.body.id}`)).status]).toEqual([name, 404])
    }
    expect((await call('anonymous opens the hand-in', null, 'get', `/submissions/${sub.body.id}`)).status).toBe(401)
    const theirs = await call('amani tries to hand in keza\'s project', amani, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: outcome(2, c.pf2) })
    expect(theirs.status).toBe(404)
    // Cross-project: keza's second project, handed in with the first project's run.
    const second = await call('keza creates a second project', c.keza, 'post', '/projects', { name: 'Robot', type: 'combined', content: fixture.projects[1].document })
    const crossed = await call('keza hands in the second project with the first one\'s run', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: second.body.id, outcome: outcome(2, c.pf2) })
    expect([crossed.status, crossed.body.outcome?.matches]).toEqual([201, false])
  })

  test('6 · immutable snapshots: after the project is changed and handed in again, the earlier version, its outcome row and its stored copy are exactly as they were', async () => {
    const c = await classroom()
    const first = await call('first hand-in (v 1, PF1)', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: outcome(1, c.pf1) })
    const before = { row: await row(first.body.versionId), version: await t.prisma.projectVersion.findUniqueOrThrow({ where: { id: first.body.versionId } }) }
    const changed = project(); (changed.definition.iot as { project: { topics: unknown } }).project.topics = ['farm/q']
    expect((await call('the learner changes the project', c.keza, 'put', `/projects/${c.projectId}/content`, { content: changed })).status).toBe(200)
    const now = (await t.prisma.projectContent.findUniqueOrThrow({ where: { projectId: c.projectId } })).document
    const second = await call('second hand-in (v 2, PF2 of the changed project)', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: outcome(2, projectFingerprintOf(now, 2)!) })
    expect([second.status, second.body.outcome?.matches, second.body.versionId !== first.body.versionId]).toEqual([201, true, true])
    expect(await row(first.body.versionId)).toEqual(before.row)
    expect(await t.prisma.projectVersion.findUniqueOrThrow({ where: { id: first.body.versionId } })).toEqual(before.version)
    // The old run handed in against the NEW version: invalid (it was made from the earlier one).
    const stale = await call('a third hand-in with the run of the earlier version', c.keza, 'post', `/classes/${c.cls.id}/submissions`, { projectId: c.projectId, outcome: outcome(2, c.pf2) })
    expect(stale.body.outcome?.matches).toBe(false)
  })
})
