// Phase 7 (WP7-3, D7-3, D7-4): version-3 multi-simulator projects (the shared world: zones, their devices and robot
// areas, the robot's tool, world rules for a zone) are accepted and validated on every write path — create, save,
// restore, sync — and can be handed in and read by the class teacher. Versions 1 and 2 are unchanged. A shared world in a
// version-1 or version-2 document, a malformed world and newer versions are refused; nothing is stored as less.
//
// The fixture is what the real client writes: generated from the frontend builders (test/fixtures/combined-v3.json).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkContent } from '../src/contracts/content'
import { WORLD_LIMITS } from '../src/contracts/sharedWorld'
import { school, student, register, testApp, wipe, type Account, type TestApp } from './helpers'

type Zone = { id: string; name: string; region?: Record<string, unknown>; conditions: Record<string, unknown>; devices: unknown[]; [k: string]: unknown }
type Def = { schemaVersion: number; modules: string[]; connections: Record<string, unknown>[]; world?: { zones: Zone[]; robotTool?: Record<string, unknown> }; iot?: { world: Record<string, unknown>[] }; [k: string]: unknown }
type Content = { kind: string; v: number; definition: Def; page: unknown; [k: string]: unknown }
const fixture = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'combined-v3.json'), 'utf8')) as { v3: Content }).v3
const v2fixture = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'combined-projects.json'), 'utf8')) as { v2: Content }).v2
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
const v3 = () => copy(fixture)
const change = (f: (d: Def) => void) => { const c = v3(); f(c.definition); return c }

describe('validation (checkContent): version 3', () => {
  test('the client\'s own version-3 project is accepted: two zones, a robot area, the robot\'s tool, a zone world rule and a v2 rule', () => {
    const c = v3()
    expect(c.definition.schemaVersion).toBe(3)
    expect(c.definition.world!.zones.map((z) => z.id)).toEqual(['field', 'barn'])
    expect(c.definition.world!.robotTool).toBeDefined()
    expect(c.definition.iot!.world[0].zone).toBe('field')
    expect(checkContent('combined', c)).toMatchObject({ ok: true, kind: 'combined' })
  })

  test('a shared world saved as version 1 or 2 is refused: never stored where an older EduBot would silently drop it', () => {
    for (const version of [1, 2]) {
      const c = v3()
      c.definition.schemaVersion = version
      const r = checkContent('combined', c)
      expect(r.ok).toBe(false)
      expect(!r.ok && r.message).toMatch(/must be saved as version 3/)
    }
    const zoneRuleOnly = v3()
    delete zoneRuleOnly.definition.world
    zoneRuleOnly.definition.schemaVersion = 2
    expect(checkContent('combined', zoneRuleOnly).ok).toBe(false)
  })

  // Phase 7 (WP7-4 finalization, D7-4): goal actions need version 3, like the shared world.
  test('a goal action (robot.goTo, robot.inspect) is accepted in version 3 and refused in versions 1 and 2, in any action of a rule', () => {
    const goal = (type: string, where: 'to' | 'andThen') => {
      const c = copy(v2fixture)
      const action = { target: 'robotics', type, payload: { place: 'Field' } }
      c.definition.connections = [{ id: 'go', from: { type: 'web.button.clicked' }, ...(where === 'to' ? { to: action } : { to: { target: 'robotics', type: 'robot.stop', payload: {} }, andThen: [action] }) }]
      return c
    }
    for (const type of ['robot.goTo', 'robot.inspect']) {
      for (const where of ['to', 'andThen'] as const) {
        for (const version of [1, 2]) {
          const c = goal(type, where)
          c.definition.schemaVersion = version
          const r = checkContent('combined', c)
          expect(!r.ok && r.message).toMatch(/sends the robot to places \(go to, inspect\), so it must be saved as version 3/)
        }
        const ok = goal(type, where)
        ok.definition.schemaVersion = 3
        expect(checkContent('combined', ok)).toMatchObject({ ok: true })
      }
    }
  })

  // Phase 7 (WP7-5, D7-4): goal controllers are a version-3 feature, checked structurally.
  test('goal controllers: accepted in version 3; refused in versions 1 and 2; a malformed one refused with the reason', () => {
    const ctl = { id: 'keep-field', name: 'Keep the Field moist', goal: { kind: 'keep', sensor: 'soil', zone: 'field', min: 40, max: 60, direction: 'raise' }, gate: { answer: 'needs_water', minConfidence: 0.7, zone: 'field' },
      act: [{ target: 'iot', type: 'iot.actuator.set', payload: { actuator: 'pump', on: true } }], stop: [{ target: 'iot', type: 'iot.actuator.set', payload: { actuator: 'pump', on: false } }] }
    const reach = { id: 'go', name: 'Go to the Field', goal: { kind: 'reach', place: 'Field' }, act: [{ target: 'robotics', type: 'robot.servo', payload: { angle: 170 } }], fallback: [{ target: 'robotics', type: 'robot.stop', payload: {} }] }
    expect(checkContent('combined', change((d) => { d.controllers = [ctl, reach] }))).toMatchObject({ ok: true })
    for (const version of [1, 2]) {
      const c = copy(v2fixture)
      c.definition.schemaVersion = version
      c.definition.controllers = [ctl]
      const r = checkContent('combined', c)
      expect(!r.ok && r.message).toMatch(/has goal controllers, so it must be saved as version 3/)
    }
    const bad: [string, unknown, RegExp][] = [
      ['not a list', { x: 1 }, /must be a list/],
      ['too many', Array.from({ length: 5 }, (_, i) => ({ ...ctl, id: `c${i}` })), /too many goal controllers: at most 4/],
      ['bad id', [{ ...ctl, id: 'Keep Field!' }], /no valid id/],
      ['same id', [ctl, ctl], /needs its own id/],
      ['unknown value', [{ ...ctl, goal: { ...ctl.goal, sensor: 'gold' } }], /keeps a value EduBot does not measure/],
      ['bad band', [{ ...ctl, goal: { ...ctl.goal, min: 60, max: 40 } }], /lowest value below its highest/],
      ['no correction', [{ ...ctl, act: [] }], /at least one step to correct/],
      ['threshold too high', [{ ...ctl, gate: { answer: 'needs_water', minConfidence: 0.99 } }], /confidence between 0.5 and 0.95/],
      ['threshold too low', [{ ...ctl, gate: { answer: 'needs_water', minConfidence: 0.4 } }], /confidence between 0.5 and 0.95/],
      ['a step a controller may not take', [{ ...ctl, act: [{ target: 'robotics', type: 'robot.move', payload: {} }] }], /a step a goal controller may not take/],
      ['wrong part', [{ ...ctl, act: [{ target: 'robotics', type: 'iot.actuator.set', payload: {} }] }], /to the wrong part/],
      ['too many steps', [{ ...ctl, act: Array.from({ length: 6 }, () => ctl.act[0]) }], /too many steps: at most 5/],
      ['unknown goal', [{ ...ctl, goal: { kind: 'dance' } }], /goal EduBot does not know/],
    ]
    for (const [name, controllers, words] of bad) {
      const r = checkContent('combined', change((d) => { d.controllers = controllers as never }))
      expect(r.ok).toBe(false)
      expect([name, !r.ok && r.message]).toEqual([name, expect.stringMatching(words)])
    }
  })

  // Phase 7 (WP7-7, D-3): "Sort what you find" is a goal controller kind (version 3), checked structurally.
  test('a "sort what you find" goal: accepted in version 3; refused in versions 1 and 2; a malformed one refused with the reason', () => {
    const sort = { id: 'sort', name: 'Sort what you find', goal: { kind: 'sort', items: ['Object 1', 'Object 2'], bins: { Apple: 'Fruit bin', Ball: 'Toy bin' }, minConfidence: 0.7 }, act: [{ target: 'robotics', type: 'robot.servo', payload: { angle: 90 } }] }
    expect(checkContent('combined', change((d) => { d.controllers = [sort] }))).toMatchObject({ ok: true })
    for (const version of [1, 2]) {
      const c = copy(v2fixture)
      c.definition.schemaVersion = version
      c.definition.controllers = [sort]
      const r = checkContent('combined', c)
      expect(!r.ok && r.message).toMatch(/has goal controllers, so it must be saved as version 3/)
    }
    const bad: [string, unknown, RegExp][] = [
      ['no objects', { ...sort.goal, items: [] }, /1 to 10 objects to inspect/],
      ['too many objects', { ...sort.goal, items: Array.from({ length: 11 }, (_, i) => `Object ${i}`) }, /1 to 10 objects to inspect/],
      ['an object twice', { ...sort.goal, items: ['Object 1', 'object 1'] }, /lists an object twice/],
      ['no bins', { ...sort.goal, bins: {} }, /1 to 10 labels, each with its bin/],
      ['bins not a map', { ...sort.goal, bins: ['Fruit bin'] }, /which bin each label goes to/],
      ['threshold too low', { ...sort.goal, minConfidence: 0.4 }, /confidence between 0.5 and 0.95/],
      ['threshold missing', { ...sort.goal, minConfidence: undefined }, /confidence between 0.5 and 0.95/],
    ]
    for (const [name, goal, words] of bad) {
      const r = checkContent('combined', change((d) => { d.controllers = [{ ...sort, goal }] as never }))
      expect([name, !r.ok && r.message]).toEqual([name, expect.stringMatching(words)])
    }
    const extras: [string, Record<string, unknown>, RegExp][] = [
      ['an AI gate', { gate: { answer: 'needs_water', minConfidence: 0.7 } }, /no AI gate/],
      ['stop steps', { stop: [{ target: 'robotics', type: 'robot.stop', payload: {} }] }, /no stop or fallback steps/],
      ['fallback steps', { fallback: [{ target: 'robotics', type: 'robot.stop', payload: {} }] }, /no stop or fallback steps/],
      ['a goal step at the bin', { act: [{ target: 'robotics', type: 'robot.goTo', payload: { place: 'Dock' } }] }, /cannot send the robot elsewhere/],
    ]
    for (const [name, extra, words] of extras) {
      const r = checkContent('combined', change((d) => { d.controllers = [{ ...sort, ...extra }] as never }))
      expect([name, !r.ok && r.message]).toEqual([name, expect.stringMatching(words)])
    }
  })

  test('versions 1 and 2 are unchanged, and a newer version (4) is refused', () => {
    expect(checkContent('combined', copy(v2fixture)).ok).toBe(true)
    const newer = v3(); newer.definition.schemaVersion = 4
    const r = checkContent('combined', newer)
    expect(!r.ok && r.message).toMatch(/newer EduBot/)
  })

  test('a malformed shared world is refused, with the reason in words', () => {
    const cases: [string, Content, RegExp][] = [
      ['no zones list', change((d) => { (d.world as unknown) = { zones: 'all' } }), /must list its zones/],
      ['no zone', change((d) => { d.world!.zones = [] }), /at least one zone/],
      ['too many zones', change((d) => { d.world!.zones = Array.from({ length: WORLD_LIMITS.zones + 1 }, (_, i) => ({ id: `z${i}`, name: `Z${i}`, conditions: {}, devices: [] })) }), /too many zones: at most 6/],
      ['bad id', change((d) => { d.world!.zones[0].id = 'Field Zone!' }), /no valid id/],
      ['same id', change((d) => { d.world!.zones[1].id = 'field' }), /needs its own id/],
      ['no name', change((d) => { d.world!.zones[0].name = '   ' }), /needs a name/],
      ['bad area', change((d) => { d.world!.zones[0].region = { x: 0, y: 0, width: -5, height: 10 } }), /area outside the possible worlds/],
      ['unreadable area', change((d) => { d.world!.zones[0].region = { x: 'left' } }), /area that is not readable/],
      ['unknown condition', change((d) => { d.world!.zones[0].conditions = { magic: 3 } }), /condition EduBot does not know/],
      ['condition not a number', change((d) => { d.world!.zones[0].conditions = { soil: 'wet' } }), /not a number/],
      ['device in two zones', change((d) => { d.world!.zones[1].devices = [...d.world!.zones[0].devices] }), /already in another zone/],
      ['device id', change((d) => { d.world!.zones[0].devices = [42] }), /device without a valid id/],
      ['tool rate', change((d) => { d.world!.robotTool!.perSecond = 999 }), /rate from -20 to 20/],
      ['tool angle', change((d) => { d.world!.robotTool!.activeFromAngle = 270 }), /servo angle from 0 to 180/],
      ['tool condition', change((d) => { d.world!.robotTool!.condition = 'motion' }), /condition EduBot does not know/],
      ['zone rule id', change((d) => { d.iot!.world[0].zone = 'NOT VALID' }), /world rule names a zone/],
    ]
    for (const [name, c, msg] of cases) {
      const r = checkContent('combined', c)
      expect([name, r.ok]).toEqual([name, false])
      expect(!r.ok && r.message).toMatch(msg)
    }
  })
})

// ── Over HTTP: every write path, hand-in, teacher retrieval, authorization ────────────────────────────────────────────
let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })
const A = '/api/v1'
const content = (who: Account, id: string) => t.http().get(`${A}/projects/${id}/content`).set(who.auth)
const create = (who: Account, c: unknown) => t.http().post(`${A}/projects`).set(who.auth).send({ name: 'Farm', type: 'combined', content: c })

describe('version 3: save, retrieval, restore and sync', () => {
  test('created, read back exactly (unknown fields kept), saved again and restored from a checkpoint', async () => {
    const me = await register(t, 'keza')
    const c = v3()
    c.definition.world!.zones[0].futureNote = { kept: true }
    const made = await create(me, c)
    expect(made.status).toBe(201)
    expect((await content(me, made.body.id)).body.content).toEqual(c)
    const checkpoint = await t.http().post(`${A}/projects/${made.body.id}/versions`).set(me.auth).send({ label: 'before' })
    expect(checkpoint.status).toBe(201)
    const edited = copy(c)
    edited.definition.world!.zones[1].conditions = { soil: 20 }
    expect((await t.http().put(`${A}/projects/${made.body.id}/content`).set(me.auth).send({ content: edited })).status).toBe(200)
    expect((await content(me, made.body.id)).body.content).toEqual(edited)
    expect((await t.http().post(`${A}/projects/${made.body.id}/versions/${checkpoint.body.id}/restore`).set(me.auth).send({})).status).toBe(200)
    expect((await content(me, made.body.id)).body.content).toEqual(c)
  })

  test('invalid version-3 content, a world saved as version 2, and version 4 are refused with 422; the stored copy is untouched', async () => {
    const me = await register(t, 'keza')
    const made = await create(me, v3())
    const before = (await content(me, made.body.id)).body
    const asV2 = v3(); asV2.definition.schemaVersion = 2
    const v4 = v3(); v4.definition.schemaVersion = 4
    for (const bad of [asV2, v4, change((d) => { d.world!.zones[0].id = 'BAD' })]) {
      const r = await t.http().put(`${A}/projects/${made.body.id}/content`).set(me.auth).send({ content: bad })
      expect([r.status, r.body.error?.code]).toEqual([422, 'content_invalid'])
    }
    expect((await content(me, made.body.id)).body).toEqual(before)
  })

  test('a version-3 project made offline is created by sync and updated by sync; a malformed world is rejected by sync', async () => {
    const me = await register(t, 'keza')
    const id = 'proj_offline_v3_world'
    const push = async (operations: unknown[]) => { const r = await t.http().post(`${A}/sync/push`).set(me.auth).send({ deviceId: 'device-a', operations }); expect(r.status).toBe(200); return r.body.results as { status: string; revision?: number; error?: { code: string } }[] }
    const [made] = await push([{ opId: randomUUID(), entity: 'project', entityId: id, action: 'create', clientRevision: 1, payload: { id, name: 'Offline farm', type: 'combined', content: v3() } }])
    expect(made.status).toBe('applied')
    const edited = change((d) => { d.world!.zones.pop() })
    const [updated] = await push([{ opId: randomUUID(), entity: 'project', entityId: id, action: 'update', clientRevision: 2, baseRevision: made.revision, payload: { id, name: 'Offline farm', type: 'combined', content: edited } }])
    expect(updated.status).toBe('applied')
    expect((await content(me, id)).body.content).toEqual(edited)
    const [bad] = await push([{ opId: randomUUID(), entity: 'project', entityId: id, action: 'update', clientRevision: 3, baseRevision: updated.revision, payload: { id, name: 'Offline farm', type: 'combined', content: change((d) => { d.world!.robotTool!.perSecond = 0 }) } }])
    expect([bad.status, bad.error?.code]).toEqual(['rejected', 'content_invalid'])
    expect((await content(me, id)).body.content).toEqual(edited)
  })
})

describe('version 3: hand-in, teacher retrieval and authorization', () => {
  test('the class teacher reads exactly the handed-in version-3 project; another school\'s teacher and a classmate cannot (404); the teacher cannot change it', async () => {
    const s = await school(t)
    const other = await school(t, 'otto')
    const keza = await student(t, 'keza', s.cls.joinCode)
    const amani = await student(t, 'amani', s.cls.joinCode)
    const made = await create(keza, v3())
    const sub = await t.http().post(`${A}/classes/${s.cls.id}/submissions`).set(keza.auth).send({ projectId: made.body.id })
    expect(sub.status).toBe(201)
    const opened = await t.http().get(`${A}/submissions/${sub.body.id}`).set(s.teacher.auth)
    expect(opened.status).toBe(200)
    expect(opened.body.content).toEqual(v3())
    expect((await t.http().get(`${A}/submissions/${sub.body.id}`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/submissions/${sub.body.id}`).set(amani.auth)).status).toBe(404)
    const before = (await content(keza, made.body.id)).body
    expect((await t.http().put(`${A}/projects/${made.body.id}/content`).set(s.teacher.auth).send({ content: change((d) => { delete d.world }) })).status).toBe(403)
    expect((await content(keza, made.body.id)).body).toEqual(before)
  })
})
