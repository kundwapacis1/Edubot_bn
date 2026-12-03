// Phase 7 — WP7-9 (D7-8 (a), W9-1 to W9-13, §16.12 of docs/architecture/phase-7-plan.md): a learner may attach ONE run
// outcome to a hand-in. The server checks it strictly (contracts/runOutcome.ts), computes the handed-in version's project
// fingerprint itself, stores the outcome with that immutable version (SubmissionOutcome), and shows it only to the
// existing readers of the hand-in. The fixture is made by the frontend (real builders, real runs); the frontend checks it
// too, so the two fingerprint implementations cannot drift apart unnoticed.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  canonicalJson, checkHandInOutcome, fingerprint, HAND_IN_OUTCOME_MAX_BYTES, OUTCOME_ENDS, OUTCOME_GOAL_KINDS, OUTCOME_GOAL_STATES, OUTCOME_LIMITS,
  OUTCOME_STATUSES, projectFingerprintOf, runKeyText,
} from '../src/contracts/runOutcome'
import { emptyContent } from '../src/contracts/content'
import { register, school, student, testApp, wipe, type Account, type TestApp } from './helpers'

type Doc = { kind: string; v: number; definition: Record<string, unknown>; page: unknown }
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'run-outcome.json'), 'utf8')) as {
  projects: { name: string; document: Doc; rereadDefinition: Record<string, unknown>; fingerprint: string }[]
  outcomes: ({ runDate: string; project: string } & Record<string, unknown>)[]
}
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
const front = (p: string) => readFileSync(join(__dirname, '..', '..', 'frontend', 'src', p), 'utf8')
const keepProject = () => copy(fixture.projects[0])
const keepOutcome = () => copy(fixture.outcomes[0])
/** An outcome made from the keep project's stored version (its run's fingerprint is the version's). */
const matching = (doc: Doc) => ({ ...keepOutcome(), project: projectFingerprintOf(doc)! })

describe('the fingerprint: the server computes what the client computes', () => {
  test('for every fixture project (made by the client builders): stored as the client stores it, and as the client re-reads it (other key order), the same fingerprint as the client', () => {
    expect(fixture.projects.length).toBeGreaterThanOrEqual(6)
    for (const p of fixture.projects) {
      expect([p.name, projectFingerprintOf(p.document)]).toEqual([p.name, p.fingerprint])
      expect([p.name, projectFingerprintOf({ definition: p.rereadDefinition })]).toEqual([p.name, p.fingerprint])
    }
    // The re-read definition really is in another key order (why the fingerprint is canonical).
    expect(fixture.projects.some((p) => runKeyText(p.rereadDefinition) !== runKeyText(p.document.definition))).toBe(true)
  })

  test('canonical: key order does not matter, values do; the title, brief, scenario, schema version and rule labels are not part of it', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null }, u: undefined })).toBe('{"a":{"c":null,"d":[2,{"x":2,"y":1}]},"b":1}')
    const p = keepProject()
    const fp = projectFingerprintOf(p.document)
    const d = p.document.definition
    expect(projectFingerprintOf({ definition: { ...d, brief: { description: 'changed' }, scenario: 'x', schemaVersion: 99 } })).toBe(fp)
    const conns = (d.connections as Record<string, unknown>[]).map((c) => ({ ...c, label: 'A new label' }))
    expect(projectFingerprintOf({ definition: { ...d, connections: conns } })).toBe(fp)
    const zones = copy(d.world) as { zones: { conditions: { soil: number } }[] }
    zones.zones[0].conditions.soil = 65
    expect(projectFingerprintOf({ definition: { ...d, world: zones } })).not.toBe(fp)
    expect(fingerprint('')).toMatch(/^[0-9a-f]{16}$/)
  })

  test('drift guard: the limits, enumerations, size and hash constants are the client\'s', () => {
    const contract = front('lib/studio/handInOutcome.ts')
    const fpSource = front('lib/combined/projectFingerprint.ts')
    const record = front('lib/combined/runRecord.ts')
    const key = front('lib/combined/runKey.ts')
    expect(Number(/HAND_IN_OUTCOME_MAX_BYTES = (\d+)/.exec(contract)?.[1])).toBe(HAND_IN_OUTCOME_MAX_BYTES)
    // The limits block, word for word (both are built from the same CONTROLLER_LIMITS, which contract-drift.spec guards).
    const block = (src: string) => /export const OUTCOME_LIMITS = \{([\s\S]*?)\} as const/.exec(src)?.[1].replace(/\s+/g, ' ').trim()
    expect(block(contract)).toBeTruthy()
    expect(block(contract)).toBe(block(readFileSync(join(__dirname, '..', 'src', 'contracts', 'runOutcome.ts'), 'utf8')))
    expect(OUTCOME_LIMITS.goals).toBe(4)
    const list = (name: string) => [...(new RegExp(`${name}[^=]*= \\[([^\\]]*)\\]`).exec(contract)?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((x) => x[1])
    expect(list('OUTCOME_STATUSES')).toEqual([...OUTCOME_STATUSES])
    expect(list('OUTCOME_ENDS')).toEqual([...OUTCOME_ENDS])
    expect(list('OUTCOME_GOAL_KINDS')).toEqual([...OUTCOME_GOAL_KINDS])
    expect(list('OUTCOME_GOAL_STATES')).toEqual([...OUTCOME_GOAL_STATES])
    expect(record).toContain('const FNV_OFFSET = 0x811c9dc5')
    expect(record).toContain('const DJB_START = 5381')
    expect(record).toContain('Math.imul(h, 0x01000193)')
    expect(record).toContain('Math.imul(h, 33) ^ s.charCodeAt(i)')
    expect(fpSource).toContain('.sort()')
    expect(key).toMatch(/const \{ brief: _brief, scenario: _scenario, schemaVersion: _version, \.\.\.runtime \} = def/)
    expect(key).toMatch(/connections: runtime\.connections\.map\(\(\{ label: _label, \.\.\.c \}\)/)
  })
})

describe('the outcome contract (strict, bounded)', () => {
  test('the client\'s outcomes from real runs (keep with an AI gate, reach, sort) are accepted', () => {
    for (const o of fixture.outcomes) expect(checkHandInOutcome(o)).toMatchObject({ ok: true })
  })

  test('refused: unknown fields at any level, missing fields, wrong types and ranges, unknown metric names, unsupported versions, a bad fingerprint, a bad date, an inconsistent repeatability', () => {
    const bad: [string, (o: Record<string, any>) => void][] = [
      ['an unknown top-level field', (o) => { o.startedAt = 1 }],
      ['an exact time instead of a date', (o) => { o.runDate = '2026-11-25T09:30:00Z' }],
      ['a date that does not exist', (o) => { o.runDate = '2026-02-30' }],
      ['a missing field', (o) => { delete o.status }],
      // Task A (§16.17): versions 1 (PF1) and 2 (PF2) are supported; every other version is still refused.
      ['an unsupported version (3)', (o) => { o.v = 3 }],
      ['an unsupported version (0)', (o) => { o.v = 0 }],
      ['a version given as text', (o) => { o.v = '2' }],
      ['a fractional version', (o) => { o.v = 1.5 }],
      ['a version-1 run summary', (o) => { o.summaryVersion = 1 }],
      ['a bad fingerprint', (o) => { o.project = 'XYZ' }],
      ['an unknown status', (o) => { o.status = 'great' }],
      ['a negative duration', (o) => { o.duration = -1 }],
      ['an unknown metric name', (o) => { o.metrics.waterLitres = 3 }],
      ['a decision-chain checkpoint list', (o) => { o.repeat.chain = { marks: [] } }],
      ['a non-repeatable run without its reason', (o) => { o.repeat.repeatable = false; o.repeat.reasons = [] }],
      ['a repeatable run with a reason', (o) => { o.repeat.reasons = ['x'] }],
      ['a reason too long', (o) => { o.repeat.repeatable = false; o.repeat.reasons = ['x'.repeat(201)] }],
      ['too many reasons', (o) => { o.repeat.repeatable = false; o.repeat.reasons = Array.from({ length: 7 }, (_, i) => `r${i}`) }],
      ['a step that is not 0.1', (o) => { o.repeat.step = 0.25 }],
      ['a confidence above 1', (o) => { o.metrics.ai.min = 1.5 }],
      ['answers without a confidence', (o) => { o.metrics.ai = { answers: 3, min: null, mean: null } }],
      ['a goal with an unknown field', (o) => { o.metrics.goals[0].score = 10 }],
      ['a goal with an unknown state', (o) => { o.metrics.goals[0].state = 'winning' }],
      ['a device id in a pump', (o) => { o.metrics.pumps = [{ pump: 1, zone: 'field', onSeconds: 3, deviceId: 'dev-1' }] }],
      ['a bad zone id', (o) => { o.metrics.pumps = [{ pump: 1, zone: 'Field Zone!', onSeconds: 3 }] }],
      ['a fractional collision count', (o) => { o.metrics.collisions = 1.5 }],
      ['not an object', () => undefined],
    ]
    for (const [why, f] of bad) {
      const o = keepOutcome() as Record<string, any>
      f(o)
      const r = checkHandInOutcome(why === 'not an object' ? [o] : o)
      expect([why, r.ok]).toEqual([why, false])
    }
  })

  test('16 KB: the whole serialized attachment — exactly 16 KB passes the size check, one byte more is refused with 413; the largest valid outcome fits', () => {
    // The largest valid outcome: 32 pumps, 6 reasons of 200 characters, the longest goal names.
    const big = keepOutcome() as Record<string, any>
    big.metrics.pumps = Array.from({ length: 32 }, (_, i) => ({ pump: i + 1, zone: null, onSeconds: 1 }))
    big.repeat.repeatable = false
    big.repeat.reasons = Array.from({ length: 6 }, () => 'z'.repeat(200))
    for (const g of big.metrics.goals) g.name = 'n'.repeat(40)
    const size = Buffer.byteLength(JSON.stringify(big), 'utf8')
    expect(size).toBeLessThan(HAND_IN_OUTCOME_MAX_BYTES) // the largest VALID outcome fits: the bound is never reached by a real one
    expect(checkHandInOutcome(big)).toMatchObject({ ok: true })
    // Over the limit: the size is checked first, whatever the content.
    const over = keepOutcome() as Record<string, any>
    over.padding = 'p'.repeat(HAND_IN_OUTCOME_MAX_BYTES)
    expect(checkHandInOutcome(over)).toMatchObject({ ok: false, status: 413 })
    const exact = keepOutcome() as Record<string, any>
    exact.padding = ''
    exact.padding = 'p'.repeat(HAND_IN_OUTCOME_MAX_BYTES - Buffer.byteLength(JSON.stringify(exact), 'utf8'))
    expect(Buffer.byteLength(JSON.stringify(exact), 'utf8')).toBe(HAND_IN_OUTCOME_MAX_BYTES)
    expect(checkHandInOutcome(exact)).toMatchObject({ ok: false, status: 422 }) // exactly 16 KB passes the size check; the unknown field is then refused
    exact.padding = `${exact.padding}p`
    expect(checkHandInOutcome(exact)).toMatchObject({ ok: false, status: 413 })
  })
})

// ── over HTTP ────────────────────────────────────────────────────────────────────────────────────────────────────────
let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })
const A = '/api/v1'
const create = (who: Account, c: unknown, type = 'combined') => t.http().post(`${A}/projects`).set(who.auth).send({ name: 'Watering', type, content: c })
const handIn = (who: Account, classId: string, body: Record<string, unknown>) => t.http().post(`${A}/classes/${classId}/submissions`).set(who.auth).send(body)
const open = (who: Account, id: string) => t.http().get(`${A}/submissions/${id}`).set(who.auth)

async function classroom() {
  const s = await school(t)
  const keza = await student(t, 'keza', s.cls.joinCode)
  const p = keepProject()
  const made = await create(keza, p.document)
  expect(made.status).toBe(201)
  return { ...s, keza, projectId: made.body.id as string, doc: p.document }
}

describe('hand-in with an outcome: stored with the immutable version, read only by the hand-in\'s readers', () => {
  test('a hand-in WITHOUT an outcome works as before (no outcome field needed, none stored, "outcome": null)', async () => {
    const c = await classroom()
    const sub = await handIn(c.keza, c.cls.id, { projectId: c.projectId })
    expect(sub.status).toBe(201)
    expect(sub.body.outcome).toBeNull()
    expect((await open(c.teacher, sub.body.id)).body.outcome).toBeNull()
    expect(await t.prisma.submissionOutcome.count()).toBe(0)
  })

  test('a matching outcome is stored with that version (the server\'s own fingerprint, matches = true) and the class teacher reads it, labelled as reported by the learner\'s device', async () => {
    const c = await classroom()
    const outcome = matching(c.doc)
    const sub = await handIn(c.keza, c.cls.id, { projectId: c.projectId, outcome })
    expect(sub.status).toBe(201)
    expect(sub.body.outcome).toEqual({ reportedBy: 'learner-device', matches: true, runDate: outcome.runDate })
    const row = await t.prisma.submissionOutcome.findUniqueOrThrow({ where: { versionId: sub.body.versionId } })
    expect(row.matches).toBe(true)
    expect(row.projectFingerprint).toBe(fixture.projects[0].fingerprint)
    expect(row.document).toEqual(outcome)
    expect(row.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(outcome), 'utf8'))
    const teacher = await open(c.teacher, sub.body.id)
    expect(teacher.status).toBe(200)
    expect(teacher.body.outcome).toEqual({ reportedBy: 'learner-device', matches: true, runDate: outcome.runDate, outcome })
    expect((await open(c.keza, sub.body.id)).body.outcome.matches).toBe(true) // the learner sees what they handed in
  })

  test('a run of ANOTHER version: the server marks it invalid for the version (matches = false) and never presents its metrics as the version\'s outcome', async () => {
    const c = await classroom()
    const other = { ...keepOutcome(), project: fixture.projects[2].fingerprint } // a sort project's run
    const sub = await handIn(c.keza, c.cls.id, { projectId: c.projectId, outcome: other })
    expect(sub.status).toBe(201)
    expect(sub.body.outcome).toEqual({ reportedBy: 'learner-device', matches: false, runDate: other.runDate })
    const teacher = (await open(c.teacher, sub.body.id)).body.outcome
    expect(teacher).toEqual({ reportedBy: 'learner-device', matches: false, runDate: other.runDate })
    expect(teacher.outcome).toBeUndefined()
    // The client's fingerprint claim is never trusted: the server's own is stored.
    expect((await t.prisma.submissionOutcome.findFirstOrThrow()).projectFingerprint).toBe(fixture.projects[0].fingerprint)
  })

  test('refused with words, and NOTHING handed in: malformed, oversized, unknown fields (also at the top level), a project that is not a Studio project', async () => {
    const c = await classroom()
    const cases: [Record<string, unknown>, number, string][] = [
      [{ projectId: c.projectId, outcome: { ...matching(c.doc), extra: 1 } }, 422, 'validation_failed'],
      [{ projectId: c.projectId, outcome: { ...matching(c.doc), runDate: 'yesterday' } }, 422, 'validation_failed'],
      [{ projectId: c.projectId, outcome: { ...matching(c.doc), padding: 'p'.repeat(HAND_IN_OUTCOME_MAX_BYTES) } }, 413, 'content_too_large'],
      [{ projectId: c.projectId, outcome: 'not an object' }, 400, 'bad_request'],
      [{ projectId: c.projectId, outcome: matching(c.doc), note: 'an unknown top-level field' }, 400, 'bad_request'],
    ]
    for (const [body, status, code] of cases) {
      const r = await handIn(c.keza, c.cls.id, body)
      expect([r.status, r.body.error?.code]).toEqual([status, code])
      expect(typeof r.body.error?.message).toBe('string')
    }
    const web = await create(c.keza, emptyContent('robotics'), 'robotics')
    expect(web.status).toBe(201)
    const r = await handIn(c.keza, c.cls.id, { projectId: web.body.id, outcome: matching(c.doc) })
    expect([r.status, r.body.error?.message]).toEqual([422, 'Only a run of a Project Studio project can be attached to its hand-in.'])
    expect(await t.prisma.submission.count()).toBe(0)
    expect(await t.prisma.submissionOutcome.count()).toBe(0)
    expect(await t.prisma.projectVersion.count({ where: { kind: 'submission' } })).toBe(0)
  })

  test('the assignment hand-in path takes the same outcome, with the same checks', async () => {
    const c = await classroom()
    const asg = await t.http().post(`${A}/assignments`).set(c.teacher.auth).send({ classId: c.cls.id, title: 'Watering', projectType: 'combined' })
    expect(asg.status).toBe(201)
    const sub = await t.http().post(`${A}/assignments/${asg.body.id}/submissions`).set(c.keza.auth).send({ projectId: c.projectId, outcome: matching(c.doc) })
    expect([sub.status, sub.body.outcome?.matches]).toEqual([201, true])
    const bad = await t.http().post(`${A}/assignments/${asg.body.id}/submissions`).set(c.keza.auth).send({ projectId: c.projectId, outcome: { ...matching(c.doc), v: 9 } })
    expect(bad.status).toBe(422)
  })

  test('W9-8: the existing readers only — the owner, the class teacher, an org admin, oversight; a classmate, another school\'s teacher and another learner get 404; nobody anonymous', async () => {
    const c = await classroom()
    const sub = await handIn(c.keza, c.cls.id, { projectId: c.projectId, outcome: matching(c.doc) })
    const amani = await student(t, 'amani', c.cls.joinCode)
    const other = await school(t, 'otto')
    const stranger = await register(t, 'stranger')
    for (const who of [amani, other.teacher, stranger]) expect((await open(who, sub.body.id)).status).toBe(404)
    expect((await t.http().get(`${A}/submissions/${sub.body.id}`)).status).toBe(401)
    const admin = await register(t, 'platform-admin', 'teacher')
    await t.prisma.user.update({ where: { id: admin.id }, data: { role: 'platform_admin' } })
    const oversight = await open(admin, sub.body.id)
    expect([oversight.status, oversight.body.outcome?.matches]).toEqual([200, true])
    // Not in class-wide or personal lists (only the single hand-in read carries it).
    const list = await t.http().get(`${A}/classes/${c.cls.id}/submissions`).set(c.teacher.auth)
    expect(list.status).toBe(200)
    expect(JSON.stringify(list.body)).not.toContain('outcome')
    expect(JSON.stringify((await t.http().get(`${A}/submissions`).set(c.keza.auth)).body)).not.toContain('outcome')
  })

  test('W9-9: handing in again without an outcome — the new version has none (never inherited); the earlier version keeps its snapshot, unchanged', async () => {
    const c = await classroom()
    const first = await handIn(c.keza, c.cls.id, { projectId: c.projectId, outcome: matching(c.doc) })
    const firstVersion = first.body.versionId as string
    const before = await t.prisma.submissionOutcome.findUniqueOrThrow({ where: { versionId: firstVersion } })
    const second = await handIn(c.keza, c.cls.id, { projectId: c.projectId })
    expect(second.status).toBe(201)
    expect(second.body.id).toBe(first.body.id) // the same hand-in, pointing at a new version
    expect(second.body.versionId).not.toBe(firstVersion)
    expect(second.body.outcome).toBeNull()
    expect((await open(c.teacher, second.body.id)).body.outcome).toBeNull()
    expect(await t.prisma.submissionOutcome.findUnique({ where: { versionId: second.body.versionId } })).toBeNull()
    expect(await t.prisma.submissionOutcome.findUniqueOrThrow({ where: { versionId: firstVersion } })).toEqual(before)
    const third = await handIn(c.keza, c.cls.id, { projectId: c.projectId, outcome: matching(c.doc) })
    expect((await open(c.teacher, third.body.id)).body.outcome.matches).toBe(true)
    expect(await t.prisma.submissionOutcome.count()).toBe(2)
    // History: each version keeps exactly what was handed in with it.
    const versions = await t.prisma.projectVersion.findMany({ where: { projectId: c.projectId, kind: 'submission' }, include: { outcome: true }, orderBy: { number: 'asc' } })
    expect(versions.map((v) => v.outcome?.matches ?? null)).toEqual([true, null, true])
  })

  test('W9-11: a queued (synchronized) hand-in carries its outcome and is checked exactly the same; without one it works as before', async () => {
    const c = await classroom()
    const push = async (payload: Record<string, unknown>) => {
      const r = await t.http().post(`${A}/sync/push`).set(c.keza.auth).send({ deviceId: 'device-a', operations: [{ opId: randomUUID(), entity: 'submission', entityId: `sub_${randomUUID().slice(0, 8)}`, action: 'create', clientRevision: 1, payload }] })
      expect(r.status).toBe(200)
      return r.body.results[0] as { status: string; error?: { code: string; message: string } }
    }
    expect(await push({ classId: c.cls.id, projectId: c.projectId, outcome: { ...matching(c.doc), extra: true } })).toMatchObject({ status: 'rejected', error: { code: 'validation_failed' } })
    expect(await t.prisma.submission.count()).toBe(0)
    expect((await push({ classId: c.cls.id, projectId: c.projectId, outcome: matching(c.doc) })).status).toBe('applied')
    const sub = await t.prisma.submission.findFirstOrThrow({ include: { version: { include: { outcome: true } } } })
    expect(sub.version.outcome?.matches).toBe(true)
    expect((await push({ classId: c.cls.id, projectId: c.projectId, outcome: { ...keepOutcome(), project: fixture.projects[1].fingerprint } })).status).toBe('applied')
    expect((await t.prisma.submission.findFirstOrThrow({ include: { version: { include: { outcome: true } } } })).version.outcome?.matches).toBe(false)
    expect((await push({ classId: c.cls.id, projectId: c.projectId })).status).toBe('applied')
    expect((await t.prisma.submission.findFirstOrThrow({ include: { version: { include: { outcome: true } } } })).version.outcome).toBeNull()
  })

  test('migration: existing hand-ins have no outcome (nothing backfilled), and reports are unaffected by outcomes', async () => {
    const c = await classroom()
    const plain = await handIn(c.keza, c.cls.id, { projectId: c.projectId })
    expect((await open(c.teacher, plain.body.id)).body.outcome).toBeNull()
    const cols = await t.prisma.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = 'SubmissionOutcome' ORDER BY column_name`
    expect(cols.map((x) => x.column_name)).toEqual(['createdAt', 'document', 'matches', 'projectFingerprint', 'sizeBytes', 'versionId'])
    const submissionCols = await t.prisma.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = 'Submission' ORDER BY column_name`
    expect(submissionCols.map((x) => x.column_name)).not.toContain('outcome')
  })
})
