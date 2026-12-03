import { randomUUID } from 'node:crypto'
import { register, school, student, testApp, webContent, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'

interface Op { opId: string; entity: string; entityId: string; action: 'create' | 'update' | 'delete'; clientRevision: number; baseRevision?: number; payload?: unknown }

const op = (o: Partial<Op> & Pick<Op, 'entity' | 'entityId'>): Op => ({ opId: randomUUID(), action: 'update', clientRevision: 1, ...o })
const projectOp = (id: string, text: string, extra: Partial<Op> = {}) =>
  op({ entity: 'project', entityId: id, action: 'create', payload: { id, name: 'Synced page', type: 'programming', content: webContent(text) }, ...extra })

async function push(who: Account, operations: Op[], deviceId = 'device-a') {
  const r = await t.http().post(`${A}/sync/push`).set(who.auth).send({ deviceId, operations })
  if (r.status !== 200) throw new Error(`push: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body.results as { opId: string; status: string; revision?: number; error?: { code: string }; conflictVersionId?: string; server?: unknown }[]
}

async function pull(who: Account, cursor?: string, limit?: number) {
  const q = new URLSearchParams({ ...(cursor ? { cursor } : {}), ...(limit ? { limit: String(limit) } : {}) })
  return t.http().get(`${A}/sync/pull?${q}`).set(who.auth)
}

/** Pull everything (all pages) from a cursor. */
async function pullAll(who: Account, cursor?: string) {
  const changes: { entity: string; entityId: string; action: string; data?: any }[] = []
  for (;;) {
    const r = await pull(who, cursor)
    if (r.status !== 200) throw new Error(`pull: ${r.status} ${JSON.stringify(r.body)}`)
    changes.push(...r.body.changes)
    cursor = r.body.cursor
    if (!r.body.hasMore) return { changes, cursor: cursor! }
  }
}

const textOf = (c: any) => c.page.children[0].properties.text

describe('push', () => {
  test('a project created offline arrives with its id and content; the owner is the session user', async () => {
    const me = await register(t, 'keza')
    const other = await register(t, 'amani')
    const id = 'proj_offline_aaaa1'
    const [r] = await push(me, [projectOp(id, 'made offline', { payload: { id, name: 'Offline', type: 'programming', ownerId: other.id, content: webContent('made offline') } })])
    expect(r.status).toBe('applied')
    const p = await t.prisma.project.findUniqueOrThrow({ where: { id }, include: { content: true } })
    expect(p.ownerId).toBe(me.id)
    expect(textOf(p.content!.document)).toBe('made offline')
  })

  test('the same operation twice is applied once (idempotent by opId)', async () => {
    const me = await register(t, 'keza')
    const o = projectOp('proj_twice_00001', 'once')
    expect((await push(me, [o]))[0].status).toBe('applied')
    expect((await push(me, [o]))[0].status).toBe('duplicate')
    expect(await t.prisma.project.count()).toBe(1)
    expect(await t.prisma.syncChange.count({ where: { entityId: 'proj_twice_00001' } })).toBe(1)
    // Another user with the same opId is a different operation.
    const other = await register(t, 'amani')
    expect((await push(other, [{ ...o, entityId: 'proj_twice_00002', payload: { ...(o.payload as object), id: 'proj_twice_00002' } }]))[0].status).toBe('applied')
  })

  test('each operation gets its own result; one failure does not undo the others', async () => {
    const me = await register(t, 'keza')
    const results = await push(me, [
      projectOp('proj_good_000001', 'good'),
      op({ entity: 'project', entityId: 'proj_bad_0000001', action: 'create', payload: { name: 'bad', type: 'programming', content: { kind: 'nonsense', v: 1 } } }),
      op({ entity: 'version', entityId: 'ver_child_000001', action: 'create', payload: { projectId: 'proj_bad_0000001', kind: 'checkpoint' } }),
      op({ entity: 'storage', entityId: 'wb_anything', action: 'update', payload: {} }),
      projectOp('proj_good_000002', 'also good'),
    ])
    expect(results.map((r) => r.status)).toEqual(['applied', 'rejected', 'rejected', 'rejected', 'applied'])
    expect(results[1].error!.code).toBe('content_invalid')
    expect(results[2].error!.code).toBe('dependency_failed')
    expect(results[3].error!.code).toBe('unsupported_entity')
  })

  test('another user’s project cannot be changed, deleted or taken over through sync', async () => {
    const owner = await register(t, 'keza')
    const thief = await register(t, 'amani')
    await push(owner, [projectOp('proj_owned_00001', 'mine')])
    const results = await push(thief, [
      projectOp('proj_owned_00001', 'stolen', { action: 'update', baseRevision: 1 }),
      op({ entity: 'project', entityId: 'proj_owned_00001', action: 'delete' }),
      op({ entity: 'version', entityId: 'ver_thief_000001', action: 'create', payload: { projectId: 'proj_owned_00001', kind: 'checkpoint' } }),
    ])
    expect(results.map((r) => [r.status, r.error?.code])).toEqual([['rejected', 'not_found'], ['rejected', 'not_found'], ['rejected', 'not_found']])
    const p = await t.prisma.project.findUniqueOrThrow({ where: { id: 'proj_owned_00001' }, include: { content: true } })
    expect([p.deletedAt, textOf(p.content!.document)]).toEqual([null, 'mine'])
    expect(await t.prisma.projectVersion.count()).toBe(0)
  })

  test('only checkpoints come from devices; submissions and restores are made by the server', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_ver_0000001', 'x')])
    const [cp, sub] = await push(me, [
      op({ entity: 'version', entityId: 'ver_cp_00000001', action: 'create', payload: { projectId: 'proj_ver_0000001', kind: 'checkpoint', label: 'Mine' } }),
      op({ entity: 'version', entityId: 'ver_sub_0000001', action: 'create', payload: { projectId: 'proj_ver_0000001', kind: 'submission' } }),
    ])
    expect([cp.status, sub.status]).toEqual(['applied', 'rejected'])
    expect(await t.prisma.projectVersion.findUnique({ where: { id: 'ver_cp_00000001' } })).toMatchObject({ kind: 'checkpoint', label: 'Mine', number: 1 })
  })
})

describe('conflicts', () => {
  test('a stale offline edit never overwrites: the server copy stays, the device’s work becomes a conflict version', async () => {
    const me = await register(t, 'keza')
    const [created] = await push(me, [projectOp('proj_conf_000001', 'start')])
    // Device B saves first (based on the created revision).
    const [b] = await push(me, [projectOp('proj_conf_000001', 'from B', { action: 'update', baseRevision: created.revision })], 'device-b')
    expect(b.status).toBe('applied')
    // Device A was offline and also edited the original.
    const [a] = await push(me, [projectOp('proj_conf_000001', 'from A', { action: 'update', baseRevision: created.revision })], 'device-a')
    expect(a.status).toBe('conflict')
    expect(textOf((a.server as any).content)).toBe('from B')
    const p = await t.prisma.project.findUniqueOrThrow({ where: { id: 'proj_conf_000001' }, include: { content: true } })
    expect(textOf(p.content!.document)).toBe('from B')
    const v = await t.prisma.projectVersion.findUniqueOrThrow({ where: { id: a.conflictVersionId! } })
    expect([v.kind, textOf(v.content)]).toEqual(['conflict', 'from A'])
  })

  test('a stale push with the same content is not a conflict', async () => {
    const me = await register(t, 'keza')
    const [created] = await push(me, [projectOp('proj_same_000001', 'start')])
    await push(me, [projectOp('proj_same_000001', 'same', { action: 'update', baseRevision: created.revision })], 'device-b')
    const [a] = await push(me, [projectOp('proj_same_000001', 'same', { action: 'update', baseRevision: created.revision })], 'device-a')
    expect(a.status).toBe('applied')
    expect(await t.prisma.projectVersion.count()).toBe(0)
  })

  test('an edit to a project deleted on another device is kept as a conflict version', async () => {
    const me = await register(t, 'keza')
    const [created] = await push(me, [projectOp('proj_del_0000001', 'start')])
    await push(me, [op({ entity: 'project', entityId: 'proj_del_0000001', action: 'delete' })], 'device-b')
    const [a] = await push(me, [projectOp('proj_del_0000001', 'still editing', { action: 'update', baseRevision: created.revision })], 'device-a')
    expect(a.status).toBe('conflict')
    expect(a.server).toBeNull()
    expect(await t.prisma.projectVersion.findFirst({ where: { projectId: 'proj_del_0000001', kind: 'conflict' } })).toBeTruthy()
  })

  test('two devices pushing edits of the same revision at the same moment: one applies, the other is kept as a conflict', async () => {
    const me = await register(t, 'keza')
    for (let round = 1; round <= 5; round++) {
      const id = `proj_race_00000${round}`
      const [created] = await push(me, [projectOp(id, 'start')])
      const [[a], [b]] = await Promise.all([
        push(me, [projectOp(id, 'from A', { action: 'update', baseRevision: created.revision })], 'device-a'),
        push(me, [projectOp(id, 'from B', { action: 'update', baseRevision: created.revision })], 'device-b'),
      ])
      expect([a.status, b.status].sort()).toEqual(['applied', 'conflict'])
      const winner = a.status === 'applied' ? 'from A' : 'from B'
      const loser = (a.status === 'conflict' ? a : b)
      const p = await t.prisma.project.findUniqueOrThrow({ where: { id }, include: { content: true } })
      expect(textOf(p.content!.document)).toBe(winner)
      expect(p.revision).toBe(created.revision! + 1)
      const v = await t.prisma.projectVersion.findUniqueOrThrow({ where: { id: loser.conflictVersionId! } })
      expect([v.kind, textOf(v.content)]).toEqual(['conflict', winner === 'from A' ? 'from B' : 'from A'])
    }
  })

  test('two REST saves with the same If-Match at the same moment: exactly one wins, the other gets 409', async () => {
    const me = await register(t, 'keza')
    const [created] = await push(me, [projectOp('proj_rest_race01', 'start')])
    const save = (text: string) => t.http().put(`${A}/projects/proj_rest_race01/content`).set(me.auth).set('If-Match', String(created.revision)).send({ content: webContent(text) })
    const [r1, r2] = await Promise.all([save('one'), save('two')])
    expect([r1.status, r2.status].sort()).toEqual([200, 409])
    const p = await t.prisma.project.findUniqueOrThrow({ where: { id: 'proj_rest_race01' }, include: { content: true } })
    expect(textOf(p.content!.document)).toBe(r1.status === 200 ? 'one' : 'two')
  })

  test('a checkpoint resent after a lost answer (new opId, same version id) is stored once', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_cp_resend01', 'x')])
    const cp = () => op({ entity: 'version', entityId: 'ver_resend_00001', action: 'create', payload: { projectId: 'proj_cp_resend01', kind: 'checkpoint', label: 'Mine' } })
    expect((await push(me, [cp()]))[0].status).toBe('applied')
    expect((await push(me, [cp()]))[0].status).toBe('applied')
    expect(await t.prisma.projectVersion.count({ where: { projectId: 'proj_cp_resend01' } })).toBe(1)
  })
})

describe('pull', () => {
  test('a first pull is a snapshot of everything the user may see, page by page', async () => {
    const me = await register(t, 'keza')
    const other = await register(t, 'amani')
    for (let i = 1; i <= 5; i++) await push(me, [projectOp(`proj_snap_00000${i}`, `p${i}`)])
    await push(other, [projectOp('proj_snap_other1', 'not mine')])
    const p1 = await pull(me, undefined, 2)
    expect(p1.body.hasMore).toBe(true)
    const all = await pullAll(me, p1.body.cursor)
    const ids = [...p1.body.changes, ...all.changes].filter((c) => c.entity === 'project').map((c) => c.entityId)
    expect(new Set(ids)).toEqual(new Set(['proj_snap_000001', 'proj_snap_000002', 'proj_snap_000003', 'proj_snap_000004', 'proj_snap_000005']))
  })

  test('after the snapshot, the feed brings only new changes; deletes and lost access arrive too', async () => {
    const s = await school(t)
    const me = await student(t, 'keza', s.cls.joinCode)
    const friend = await student(t, 'amani', s.cls.joinCode)
    await push(me, [projectOp('proj_feed_000001', 'v1'), projectOp('proj_feed_000002', 'gone soon')])
    await t.http().put(`${A}/projects/proj_feed_000001/members/${friend.id}`).set(me.auth).send({ permission: 'viewer' })
    const first = await pullAll(friend)
    expect(first.changes.map((c) => c.entityId)).toEqual(['proj_feed_000001'])
    const quiet = await pullAll(friend, first.cursor)
    expect(quiet.changes).toEqual([])

    await t.http().put(`${A}/projects/proj_feed_000001/content`).set(me.auth).send({ content: webContent('v2') })
    const next = await pullAll(friend, quiet.cursor)
    expect(next.changes).toHaveLength(1)
    expect(textOf(next.changes[0].data.content)).toBe('v2')

    await t.http().delete(`${A}/projects/proj_feed_000001/members/${friend.id}`).set(me.auth)
    const revoked = await pullAll(friend, next.cursor)
    expect(revoked.changes.map((c) => [c.entityId, c.action])).toEqual([['proj_feed_000001', 'revoked']])
    expect(revoked.changes[0].data).toBeUndefined()

    const mine = await pullAll(me)
    await push(me, [op({ entity: 'project', entityId: 'proj_feed_000002', action: 'delete' })])
    const deleted = await pullAll(me, mine.cursor)
    expect(deleted.changes.map((c) => [c.entityId, c.action])).toEqual([['proj_feed_000002', 'delete']])
  })

  test('a cursor belongs to its user; a tampered, foreign or too-old cursor answers 410', async () => {
    const me = await register(t, 'keza')
    const other = await register(t, 'amani')
    await push(me, [projectOp('proj_cur_0000001', 'x')])
    const { cursor } = await pullAll(me)
    expect((await pull(other, cursor)).status).toBe(410)
    expect((await pull(me, cursor.slice(0, -2) + 'xx')).status).toBe(410)
    const gone = await pull(me, 'garbage')
    expect([gone.status, gone.body.error.code]).toEqual([410, 'cursor_expired'])
    // Feed rows past the retention period are pruned: a cursor from before then cannot be honoured.
    for (let i = 0; i < 3; i++) await push(me, [projectOp('proj_cur_0000001', `x${i}`, { action: 'update', baseRevision: 1 + i })])
    await t.prisma.syncChange.updateMany({ data: { at: new Date(Date.now() - 40 * 86_400_000) } })
    await push(me, [projectOp('proj_cur_0000002', 'new')])
    const retention = t.app.get((await import('../src/retention/retention.service')).RetentionService)
    expect((await retention.pruneSyncFeed(new Date())).deleted).toBeGreaterThan(0)
    expect((await pull(me, cursor)).status).toBe(410)
    // Starting again without a cursor works.
    const fresh = await pullAll(me)
    expect(fresh.changes.filter((c) => c.entity === 'project')).toHaveLength(2)
  })

  test('changes committed in parallel are all delivered (feed order is commit order)', async () => {
    const users = await Promise.all(['ana', 'ben', 'cyd', 'dan'].map((u) => register(t, u)))
    for (const u of users) await push(u, [projectOp(`proj_par_${u.id.slice(-8)}`, 'start')])
    const cursors = await Promise.all(users.map(async (u) => (await pullAll(u)).cursor))
    const saves = await Promise.all(users.flatMap((u) => Array.from({ length: 5 }, (_, i) =>
      t.http().put(`${A}/projects/proj_par_${u.id.slice(-8)}/content`).set(u.auth).send({ content: webContent(`edit ${i}`) }),
    )))
    // Every save must succeed; otherwise the counts below would fail without saying why.
    expect(saves.filter((r) => r.status !== 200).map((r) => `${r.status} ${JSON.stringify(r.body)}`)).toEqual([])
    for (const [i, u] of users.entries()) {
      const { changes } = await pullAll(u, cursors[i])
      expect(changes.length).toBe(5)
      const p = await t.prisma.project.findUniqueOrThrow({ where: { id: `proj_par_${u.id.slice(-8)}` } })
      expect(changes[changes.length - 1].data.revision).toBe(p.revision)
    }
  })
})

describe('learning data reaches the other device', () => {
  test('lesson results, challenge progress, badges, datasets and experiments arrive through the feed', async () => {
    const me = await register(t, 'keza')
    const { cursor } = await pullAll(me) // device B has synced once (empty)
    const dataset = { name: 'Fruit', columns: [{ name: 'weight', kind: 'number' }, { name: 'fruit', kind: 'text' }], rows: [{ weight: 120, fruit: 'apple' }], label: 'fruit', features: ['weight'] }
    const results = await push(me, [
      op({ entity: 'lessonProgress', entityId: 'AI-N-U1', action: 'update', payload: { unitId: 'AI-N-U1', correct: 3, total: 3 } }),
      op({ entity: 'challengeProgress', entityId: 'iot|led-on|', action: 'update', payload: { area: 'iot', challengeId: 'led-on', attempts: 2, firstCompletedAt: Date.now() - 1000, xpAwarded: 999 } }),
      op({ entity: 'dataset', entityId: 'ds_fruit_000001', action: 'create', payload: dataset }),
      op({ entity: 'experiment', entityId: 'exp_fruit_00001', action: 'create', payload: { name: 'Try 1', dataset, blocks: { blocks: [] }, modelType: 'knn', accuracy: 0.9 } }),
    ])
    expect(results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied', 'applied'])
    const { changes } = await pullAll(me, cursor)
    const by = (e: string) => changes.filter((c) => c.entity === e)
    expect(by('lessonProgress')[0].data).toMatchObject({ unitId: 'AI-N-U1', correct: 3, xp: 35 })
    expect(by('challengeProgress')[0]).toMatchObject({ entityId: 'iot|led-on|', data: { status: 'completed', xpAwarded: 20 } }) // capped by the catalog
    expect(by('activityDay')).toHaveLength(1)
    expect(by('userAchievement').map((c) => c.entityId)).toEqual(expect.arrayContaining(['firstLesson']))
    expect(by('dataset')[0].data).toMatchObject({ name: 'Fruit', rows: [{ weight: 120, fruit: 'apple' }] })
    expect(by('experiment')[0].data).toMatchObject({ name: 'Try 1', accuracy: 0.9 })
    // A fresh device gets the same through its snapshot.
    const snap = await pullAll(me)
    for (const e of ['lessonProgress', 'challengeProgress', 'activityDay', 'userAchievement', 'dataset', 'experiment']) {
      expect(snap.changes.some((c) => c.entity === e)).toBe(true)
    }
    // Deleting on one device deletes on the other.
    const after = (await pullAll(me)).cursor
    await push(me, [op({ entity: 'dataset', entityId: 'ds_fruit_000001', action: 'delete' }), op({ entity: 'experiment', entityId: 'exp_fruit_00001', action: 'delete' })])
    const del = await pullAll(me, after)
    expect(del.changes.map((c) => [c.entity, c.action]).sort()).toEqual([['dataset', 'delete'], ['experiment', 'delete']])
  })
})
