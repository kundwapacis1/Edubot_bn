// Phase 6 backend compatibility fix (after WP6-8): version-2 multi-simulator projects (WP6-4 rules: ordered actions
// `andThen`, cross-simulator conditions `also`) are accepted and validated on every write path — create, save, restore,
// sync — and can be handed in and read by the class teacher. Version 1 is unchanged; newer versions and malformed rules
// are refused; nothing is stored as less than it was.
//
// The fixtures are what the real client writes: generated from the frontend Phase 6 builders (test/fixtures).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkContent } from '../src/contracts/content'
import { MAX_RULE_ACTIONS, MAX_STATE_CONDITIONS, stateValueAllowed } from '../src/contracts/combinedRules'
import { school, student, register, testApp, wipe, type Account, type TestApp } from './helpers'

type Content = { kind: string; v: number; definition: { schemaVersion: number; modules: string[]; connections: Record<string, unknown>[]; [k: string]: unknown }; page: unknown; [k: string]: unknown }
const fixtures = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'combined-projects.json'), 'utf8')) as { v2: Content; v1: Content; scenarios: Content[] }
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
const v2 = () => copy(fixtures.v2)
const v1 = () => copy(fixtures.v1)
/** The fixture's version-2 rule (ordered actions and conditions on other parts). */
const v2Rule = (c: Content) => c.definition.connections.find((r) => r.id === 'v2-rule') as Record<string, unknown> & { andThen: Record<string, unknown>[]; also: Record<string, unknown>[] }
/** v2 content with one change to its v2 rule. */
const withRule = (change: (r: ReturnType<typeof v2Rule>) => void) => { const c = v2(); change(v2Rule(c)); return c }

describe('validation (checkContent): versions 1 and 2', () => {
  test('the client\'s own version-2 project is accepted: ordered actions, every kind of cross-simulator condition, a page trigger', () => {
    const c = v2()
    expect(c.definition.schemaVersion).toBe(2)
    expect(v2Rule(c).andThen.length).toBe(2)
    expect(v2Rule(c).also.map((s) => s.value)).toEqual(['iot:soil', 'robotics:obstacle', 'iot:pump.on', 'ai:prediction'])
    expect(checkContent('combined', c)).toMatchObject({ ok: true, kind: 'combined' })
  })

  test('version 1 is unchanged: the client\'s version-1 project, the three built-in scenarios and a plain page are accepted', () => {
    for (const c of [v1(), ...fixtures.scenarios.map(copy)]) {
      expect(c.definition.schemaVersion).toBe(1)
      expect(checkContent('combined', c).ok).toBe(true)
    }
    const page = copy(fixtures.v1)
    page.definition = { schemaVersion: 1, modules: ['web'], connections: [] }
    expect(checkContent('programming', page).ok).toBe(true)
    // An empty andThen/also (the client may leave one after removing the last extra action) is still version 1.
    const empty = v1()
    Object.assign(empty.definition.connections[0], { andThen: [], also: [] })
    expect(checkContent('combined', empty).ok).toBe(true)
  })

  test('unsupported future versions and broken versions are refused with a clear message', () => {
    // Phase 7 (WP7-3): version 3 (the shared world) is now accepted, so the first newer version is 4.
    for (const [version, msg] of [[4, /newer EduBot/], [99, /newer EduBot/], [0, /no valid version/], ['2', /no valid version/], [1.5, /no valid version/], [undefined, /no valid version/]] as const) {
      const c = v2()
      c.definition.schemaVersion = version as number
      const r = checkContent('combined', c)
      expect(r.ok).toBe(false)
      expect(!r.ok && r.message).toMatch(msg)
    }
  })

  test('version-2 rules saved as version 1 are refused: never stored where an older EduBot would silently drop them', () => {
    const c = v2()
    c.definition.schemaVersion = 1
    const r = checkContent('combined', c)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toMatch(/must be saved as version 2/)
  })

  test('invalid ordered actions are refused', () => {
    const tooMany = withRule((r) => { r.andThen = Array.from({ length: MAX_RULE_ACTIONS }, () => ({ target: 'robotics', type: 'robot.stop' })) })
    const cases: [string, Content, RegExp][] = [
      ['too many', tooMany, /too many actions: at most 5/],
      ['not a list', withRule((r) => { (r as Record<string, unknown>).andThen = { target: 'robotics', type: 'robot.stop' } }), /further actions in the wrong form/],
      ['unknown command', withRule((r) => { r.andThen[0] = { target: 'robotics', type: 'robot.teleport' } }), /command EduBot does not know/],
      ['wrong part', withRule((r) => { r.andThen[0] = { target: 'iot', type: 'robot.turn' } }), /wrong part/],
      ['unknown part', withRule((r) => { r.andThen[0] = { target: 'rocket', type: 'robot.turn' } }), /unknown part/],
      ['incomplete', withRule((r) => { r.andThen[0] = { type: 'robot.turn' } }), /not complete/],
      ['unreadable settings', withRule((r) => { r.andThen[0] = { target: 'robotics', type: 'robot.turn', payload: 'left' } }), /settings that are not readable/],
      ['the AI may not ask the AI', withRule((r) => { r.andThen[0] = { target: 'ai', type: 'ai.predict', payload: { inputs: {} } } }), /its trigger may not send/],
    ]
    for (const [name, c, msg] of cases) {
      const r = checkContent('combined', c)
      expect([name, r.ok]).toEqual([name, false])
      expect(!r.ok && r.message).toMatch(msg)
    }
  })

  test('invalid cross-simulator conditions are refused', () => {
    const cases: [string, Content, RegExp][] = [
      ['too many', withRule((r) => { r.also = Array.from({ length: MAX_STATE_CONDITIONS + 1 }, () => ({ value: 'iot:soil', below: 30 })) }), /too many conditions on other parts: at most 4/],
      ['not a list', withRule((r) => { (r as Record<string, unknown>).also = { value: 'iot:soil', below: 30 } }), /wrong form/],
      ['unknown value', withRule((r) => { r.also[0] = { value: 'iot:teleporter', below: 30 } }), /value EduBot does not know/],
      ['unknown simulator', withRule((r) => { r.also[0] = { value: 'web:title', equals: 'x' } }), /value EduBot does not know/],
      ['robot field', withRule((r) => { r.also[0] = { value: 'robotics:heading', above: 1 } }), /value EduBot does not know/],
      ['no value', withRule((r) => { r.also[0] = { below: 30 } }), /does not say which value/],
      ['two comparisons', withRule((r) => { r.also[0] = { value: 'iot:soil', below: 30, above: 10 } }), /exactly one comparison/],
      ['no comparison', withRule((r) => { r.also[0] = { value: 'iot:soil' } }), /exactly one comparison/],
      ['a word for "below"', withRule((r) => { r.also[0] = { value: 'iot:soil', below: 'thirty' } }), /need a number/],
      ['an object to equal', withRule((r) => { r.also[0] = { value: 'ai:prediction', equals: { x: 1 } } }), /unreadable value/],
    ]
    for (const [name, c, msg] of cases) {
      const r = checkContent('combined', c)
      expect([name, r.ok]).toEqual([name, false])
      expect(!r.ok && r.message).toMatch(msg)
    }
    expect(['iot:soil', 'iot:pump.on', 'robotics:distance', 'robotics:light', 'robotics:obstacle', 'ai:prediction'].every(stateValueAllowed)).toBe(true)
  })

  test('malformed version-2 rules and triggers are refused safely', () => {
    const cases: [string, Content, RegExp][] = [
      ['unknown trigger', withRule((r) => { r.from = { type: 'robot.exploded' } }), /message EduBot does not know/],
      ['system trigger', withRule((r) => { r.from = { type: 'project.started' } }), /message EduBot does not know/],
      ['wrong trigger part', withRule((r) => { r.from = { type: 'ai.prediction.completed', source: 'iot' } }), /wrong part for its trigger/],
      ['condition without field', withRule((r) => { r.when = { equals: 'x' } }), /condition without a field/],
      ['condition "above" a word', withRule((r) => { r.when = [{ field: 'prediction', above: 'high' }] }), /need a number/],
      ['too many event conditions', withRule((r) => { r.when = Array.from({ length: 21 }, () => ({ field: 'prediction', equals: 'ok' })) }), /too many conditions/],
      ['duplicate rule id', (() => { const c = v2(); c.definition.connections[1].id = c.definition.connections[0].id; return c })(), /needs its own id/],
      ['first action incomplete', withRule((r) => { r.to = { target: 'robotics' } }), /connection is not complete/],
    ]
    for (const [name, c, msg] of cases) {
      const r = checkContent('combined', c)
      expect([name, r.ok]).toEqual([name, false])
      expect(!r.ok && r.message).toMatch(msg)
    }
  })

  test('rules about parts not in the project right now are accepted (D6-18 keeps them disabled; WP6-5 pauses them)', () => {
    const c = v2()
    c.definition.modules = ['web', 'iot', 'ai'] // the robot removed: its actions and condition stay, disabled
    v2Rule(c).also[0] = { value: 'iot:gas', above: 300 } // no gas sensor: paused, shown to the learner, not refused
    expect(checkContent('combined', c).ok).toBe(true)
  })
})

// ── Over HTTP: every write path, hand-in, teacher retrieval, authorization ────────────────────────────────────────────
let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })
const A = '/api/v1'
const content = (who: Account, id: string) => t.http().get(`${A}/projects/${id}/content`).set(who.auth)
async function create(who: Account, c: unknown, type = 'combined') {
  return t.http().post(`${A}/projects`).set(who.auth).send({ name: 'My Plant Helper', type, content: c })
}
async function push(who: Account, operations: unknown[]) {
  const r = await t.http().post(`${A}/sync/push`).set(who.auth).send({ deviceId: 'device-a', operations })
  expect(r.status).toBe(200)
  return r.body.results as { status: string; revision?: number; error?: { code: string; message: string } }[]
}

describe('save and retrieval', () => {
  test('a version-2 project is created, read back exactly (unknown fields kept), saved again and restored from a checkpoint', async () => {
    const me = await register(t, 'keza')
    const c = v2()
    c.definition.futureNote = { kept: true } // unknown data is stored as received, never stripped
    const made = await create(me, c)
    expect(made.status).toBe(201)
    expect((await content(me, made.body.id)).body.content).toEqual(c)
    const checkpoint = await t.http().post(`${A}/projects/${made.body.id}/versions`).set(me.auth).send({ label: 'before the change' })
    expect(checkpoint.status).toBe(201)
    const edited = copy(c)
    v2Rule(edited).andThen.reverse()
    const saved = await t.http().put(`${A}/projects/${made.body.id}/content`).set(me.auth).send({ content: edited })
    expect(saved.status).toBe(200)
    const back = (await content(me, made.body.id)).body
    expect(back.content).toEqual(edited)
    expect(back.content.definition.schemaVersion).toBe(2)
    const restored = await t.http().post(`${A}/projects/${made.body.id}/versions/${checkpoint.body.id}/restore`).set(me.auth).send({})
    expect(restored.status).toBe(200)
    expect((await content(me, made.body.id)).body.content).toEqual(c)
  })

  test('invalid version-2 content and newer versions are refused with 422; the stored copy is untouched', async () => {
    const me = await register(t, 'keza')
    const made = await create(me, v2())
    const before = (await content(me, made.body.id)).body
    const newer = v2(); newer.definition.schemaVersion = 4 // Phase 7 (WP7-3): 3 is now accepted
    for (const bad of [newer, withRule((r) => { r.also[0] = { value: 'iot:soil', below: 'x' } }), withRule((r) => { r.andThen[0] = { target: 'robotics', type: 'robot.fly' } })]) {
      const r = await t.http().put(`${A}/projects/${made.body.id}/content`).set(me.auth).send({ content: bad })
      expect([r.status, r.body.error?.code]).toEqual([422, 'content_invalid'])
    }
    expect((await create(me, newer)).status).toBe(422)
    expect((await content(me, made.body.id)).body).toEqual(before)
  })

  test('version 1 keeps working: created, saved and read back exactly', async () => {
    const me = await register(t, 'keza')
    for (const c of [v1(), ...fixtures.scenarios.map(copy)]) {
      const made = await create(me, c)
      expect(made.status).toBe(201)
      expect((await content(me, made.body.id)).body.content).toEqual(c)
      expect((await t.http().put(`${A}/projects/${made.body.id}/content`).set(me.auth).send({ content: c })).status).toBe(200)
    }
  })
})

describe('offline-to-online synchronization', () => {
  test('a version-2 project made offline is created by sync, then updated by sync; malformed content is rejected by sync', async () => {
    const me = await register(t, 'keza')
    const id = 'proj_offline_v2_0001'
    const c = v2()
    const [made] = await push(me, [{ opId: randomUUID(), entity: 'project', entityId: id, action: 'create', clientRevision: 1, payload: { id, name: 'Made offline', type: 'combined', content: c } }])
    expect(made.status).toBe('applied')
    expect((await content(me, id)).body.content).toEqual(c)
    const edited = copy(c)
    v2Rule(edited).also.pop()
    const [updated] = await push(me, [{ opId: randomUUID(), entity: 'project', entityId: id, action: 'update', clientRevision: 2, baseRevision: made.revision, payload: { id, name: 'Made offline', type: 'combined', content: edited } }])
    expect(updated.status).toBe('applied')
    expect((await content(me, id)).body.content).toEqual(edited)
    const [bad] = await push(me, [{ opId: randomUUID(), entity: 'project', entityId: id, action: 'update', clientRevision: 3, baseRevision: updated.revision, payload: { id, name: 'Made offline', type: 'combined', content: withRule((r) => { r.andThen.push({ target: 'robotics', type: 'robot.stop' }, { target: 'robotics', type: 'robot.stop' }, { target: 'robotics', type: 'robot.stop' }) }) } }])
    expect(bad.status).toBe('rejected')
    expect(bad.error?.code).toBe('content_invalid')
    expect((await content(me, id)).body.content).toEqual(edited)
    const newer = v2(); newer.definition.schemaVersion = 4 // Phase 7 (WP7-3): 3 is now accepted
    const [refused] = await push(me, [{ opId: randomUUID(), entity: 'project', entityId: 'proj_offline_v3_0001', action: 'create', clientRevision: 1, payload: { id: 'proj_offline_v3_0001', name: 'Newer', type: 'combined', content: newer } }])
    expect([refused.status, refused.error?.code]).toEqual(['rejected', 'content_invalid'])
  })
})

describe('hand-in, teacher retrieval and authorization', () => {
  async function classroom() {
    const s = await school(t)
    const other = await school(t, 'otto')
    const keza = await student(t, 'keza', s.cls.joinCode)
    const amani = await student(t, 'amani', s.cls.joinCode)
    const made = await create(keza, v2())
    const sub = await t.http().post(`${A}/classes/${s.cls.id}/submissions`).set(keza.auth).send({ projectId: made.body.id })
    return { s, other, keza, amani, project: made.body as { id: string; revision: number }, sub }
  }

  test('a learner hands in a version-2 project; the class teacher retrieves exactly that version', async () => {
    const w = await classroom()
    expect(w.sub.status).toBe(201)
    const opened = await t.http().get(`${A}/submissions/${w.sub.body.id}`).set(w.s.teacher.auth)
    expect(opened.status).toBe(200)
    expect(opened.body.content).toEqual(v2())
    expect(opened.body.project.type).toBe('combined')
  })

  test('another school\'s teacher and a classmate cannot read it (404); the teacher cannot read the working copy', async () => {
    const w = await classroom()
    expect((await t.http().get(`${A}/submissions/${w.sub.body.id}`).set(w.other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/submissions/${w.sub.body.id}`).set(w.amani.auth)).status).toBe(404)
    expect((await content(w.s.teacher, w.project.id)).status).toBe(404)
  })

  test('the teacher cannot modify or overwrite the learner\'s project, by the API or by sync; it is unchanged', async () => {
    const w = await classroom()
    const before = (await content(w.keza, w.project.id)).body
    const smaller = v1()
    expect((await t.http().put(`${A}/projects/${w.project.id}/content`).set(w.s.teacher.auth).send({ content: smaller })).status).toBe(403)
    expect((await t.http().patch(`${A}/projects/${w.project.id}`).set(w.s.teacher.auth).send({ name: 'Mine now' })).status).toBe(403)
    expect((await t.http().delete(`${A}/projects/${w.project.id}`).set(w.s.teacher.auth)).status).toBe(403)
    expect((await t.http().post(`${A}/projects/${w.project.id}/duplicate`).set(w.s.teacher.auth)).status).toBe(404)
    const [synced] = await push(w.s.teacher, [{ opId: randomUUID(), entity: 'project', entityId: w.project.id, action: 'update', clientRevision: 9, baseRevision: before.revision, payload: { id: w.project.id, name: 'x', type: 'combined', content: smaller } }])
    expect(synced.status).toBe('rejected')
    expect((await content(w.keza, w.project.id)).body).toEqual(before)
  })

  test('invalid content cannot reach a hand-in: the learner\'s malformed save is refused, and the hand-in stays valid', async () => {
    const w = await classroom()
    const bad = withRule((r) => { r.also[0] = { value: 'iot:soil' } })
    expect((await t.http().put(`${A}/projects/${w.project.id}/content`).set(w.keza.auth).send({ content: bad })).status).toBe(422)
    const again = await t.http().post(`${A}/classes/${w.s.cls.id}/submissions`).set(w.keza.auth).send({ projectId: w.project.id })
    expect(again.status).toBe(201)
    expect((await t.http().get(`${A}/submissions/${again.body.id}`).set(w.s.teacher.auth)).body.content).toEqual(v2())
  })
})
