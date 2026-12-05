import { randomUUID } from 'node:crypto'
import { loadConfig } from '../src/config/config'
import { RetentionService } from '../src/retention/retention.service'
import { register, testApp, webContent, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
let retention: RetentionService
beforeAll(async () => { t = await testApp(); retention = t.app.get(RetentionService) })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'
const HOUR = 3_600_000
const DAY = 24 * HOUR

const projectOp = (id: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ opId: randomUUID(), entity: 'project', entityId: id, action: 'create', clientRevision: 1, payload: { id, name: 'Kept work', type: 'programming', content: webContent(text) }, ...extra })

async function push(who: Account, operations: unknown[]) {
  const r = await t.http().post(`${A}/sync/push`).set(who.auth).send({ deviceId: 'device-a', operations })
  if (r.status !== 200) throw new Error(`push: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body.results as { status: string; revision?: number; conflictVersionId?: string }[]
}
const pull = (who: Account, cursor?: string) => t.http().get(`${A}/sync/pull${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`).set(who.auth)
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
/** Make every feed row (and push answer) look `days` old. */
const age = async (days: number) => {
  const at = new Date(Date.now() - days * DAY)
  await t.prisma.syncChange.updateMany({ data: { at } })
  await t.prisma.syncOperation.updateMany({ data: { receivedAt: at } })
}
const projects = (changes: { entity: string; entityId: string }[]) => changes.filter((c) => c.entity === 'project').map((c) => c.entityId).sort()

describe('stale cursors (sync-contract.md §5: 410 cursor_expired, then a full resync — never a partial guess)', () => {
  test('a cursor older than the pruned range answers 410 while newer feed rows are still kept', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_ret_old0001', 'old')])
    const { cursor: stale } = await pullAll(me)
    await push(me, [projectOp('proj_ret_old0001', 'edited, then pruned', { action: 'update', baseRevision: 1 })])
    await age(40)
    await push(me, [projectOp('proj_ret_new0001', 'recent')]) // a row inside the period stays
    const r = await retention.pruneSyncFeed(new Date())
    expect(r.deleted).toBeGreaterThan(0)
    expect(await t.prisma.syncChange.count()).toBeGreaterThan(0)

    const gone = await pull(me, stale)
    expect([gone.status, gone.body.error.code]).toEqual([410, 'cursor_expired'])
    // The documented recovery: start again without a cursor; everything the user can see comes back, the pruned edit included.
    const fresh = await pullAll(me)
    expect(projects(fresh.changes)).toEqual(['proj_ret_new0001', 'proj_ret_old0001'])
    const old = fresh.changes.find((c) => c.entityId === 'proj_ret_old0001')!
    expect(old.data.content.page.children[0].properties.text).toBe('edited, then pruned')
  })

  test('a cursor older than the pruned range answers 410 even after EVERY feed row was pruned (no minimum seq left)', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_ret_all0001', 'first')])
    const { cursor: stale } = await pullAll(me)
    // A change this device never pulled; then the whole feed ages out.
    await push(me, [projectOp('proj_ret_all0001', 'missed by the stale device', { action: 'update', baseRevision: 1 })])
    await age(40)
    expect((await retention.pruneSyncFeed(new Date())).deleted).toBeGreaterThan(0)
    expect(await t.prisma.syncChange.count()).toBe(0)

    // Before the watermark, this answered 200 with no changes: the missed edit was silently omitted.
    const gone = await pull(me, stale)
    expect([gone.status, gone.body.error.code]).toEqual([410, 'cursor_expired'])

    // The full resync brings the edit, and its cursor is valid (it starts at the watermark, not at 0).
    const fresh = await pullAll(me)
    expect(fresh.changes.find((c) => c.entityId === 'proj_ret_all0001')!.data.content.page.children[0].properties.text).toBe('missed by the stale device')
    const quiet = await pull(me, fresh.cursor)
    expect([quiet.status, quiet.body.changes]).toEqual([200, []])
    await push(me, [projectOp('proj_ret_all0002', 'after the prune')])
    expect(projects((await pullAll(me, fresh.cursor)).changes)).toEqual(['proj_ret_all0002'])
  })

  test('a current cursor keeps working across a prune and still receives every later change', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_ret_cur0001', 'one')])
    await age(40)
    const { cursor: current } = await pullAll(me) // taken after the last change: nothing was missed
    await retention.pruneSyncFeed(new Date())
    expect(await t.prisma.syncChange.count()).toBe(0)
    const same = await pull(me, current)
    expect([same.status, same.body.changes]).toEqual([200, []])
    await push(me, [projectOp('proj_ret_cur0002', 'two')])
    const next = await pullAll(me, current)
    expect(projects(next.changes)).toEqual(['proj_ret_cur0002'])
    expect((await pull(me, next.cursor)).status).toBe(200)
  })
})

describe('sync feed and push-answer retention (30 days)', () => {
  test('the boundary: rows exactly at the cutoff are kept, older ones deleted; nothing newer is ever touched', async () => {
    const me = await register(t, 'keza')
    for (let i = 1; i <= 3; i++) await push(me, [projectOp(`proj_ret_bnd000${i}`, `p${i}`)])
    const now = new Date()
    const rows = await t.prisma.syncChange.findMany({ orderBy: { seq: 'asc' } })
    const ops = await t.prisma.syncOperation.findMany({ orderBy: { receivedAt: 'asc' } })
    const cutoff = now.getTime() - 30 * DAY
    // seq 1: 1 ms older than the cutoff; seq 2: exactly at it; seq 3: inside the period.
    const ats = [cutoff - 1, cutoff, cutoff + HOUR]
    for (const [i, r] of rows.entries()) await t.prisma.syncChange.update({ where: { seq: r.seq }, data: { at: new Date(ats[i]) } })
    for (const [i, o] of ops.entries()) await t.prisma.syncOperation.update({ where: { userId_opId: { userId: o.userId, opId: o.opId } }, data: { receivedAt: new Date(ats[i]) } })

    const report = await retention.runOnce({ now })
    expect(report.failed).toEqual([])
    expect(report.syncFeed).toMatchObject({ deleted: 1, prunedThroughSeq: String(rows[0].seq) })
    expect(report.syncOperations!.deleted).toBe(1)
    expect((await t.prisma.syncChange.findMany()).map((r) => r.seq).sort()).toEqual([rows[1].seq, rows[2].seq])
    expect(await t.prisma.syncOperation.count()).toBe(2)
  })

  test('only a contiguous oldest range is pruned: an old row behind a newer one waits', async () => {
    const me = await register(t, 'keza')
    for (let i = 1; i <= 3; i++) await push(me, [projectOp(`proj_ret_gap000${i}`, `p${i}`)])
    const rows = await t.prisma.syncChange.findMany({ orderBy: { seq: 'asc' } })
    await t.prisma.syncChange.update({ where: { seq: rows[0].seq }, data: { at: new Date(Date.now() - 40 * DAY) } })
    await t.prisma.syncChange.update({ where: { seq: rows[2].seq }, data: { at: new Date(Date.now() - 40 * DAY) } })
    const r = await retention.pruneSyncFeed(new Date())
    expect([r.deleted, r.prunedThroughSeq]).toEqual([1, String(rows[0].seq)])
    expect(await t.prisma.syncChange.count()).toBe(2)
  })

  test('repeated and overlapping runs are harmless; the watermark never moves back', async () => {
    const me = await register(t, 'keza')
    for (let i = 1; i <= 4; i++) await push(me, [projectOp(`proj_ret_rep000${i}`, `p${i}`)])
    await age(40)
    const [a, b] = await Promise.all([retention.pruneSyncFeed(new Date()), retention.pruneSyncFeed(new Date())])
    expect(a.deleted + b.deleted).toBe(4)
    const mark = (await t.prisma.syncFeedState.findUniqueOrThrow({ where: { id: 1 } })).prunedThroughSeq
    const full = await retention.runOnce() // also removes the aged push answers (the feed is already pruned)
    expect([full.syncFeed!.deleted, full.syncOperations!.deleted]).toEqual([0, 4])
    const again = await retention.runOnce()
    expect([again.syncFeed!.deleted, again.syncOperations!.deleted, again.idempotencyKeys!.deleted]).toEqual([0, 0, 0])
    expect((await t.prisma.syncFeedState.findUniqueOrThrow({ where: { id: 1 } })).prunedThroughSeq).toBe(mark)
    // A run joined while one is in progress is the same run.
    const p1 = retention.runOnce(); const p2 = retention.runOnce()
    expect(p1).toBe(p2)
    await p1
  })

  test('learner and teacher work is never deleted, however old: projects, conflict copies, progress, AI data', async () => {
    const me = await register(t, 'keza')
    const [created] = await push(me, [projectOp('proj_ret_work001', 'start')])
    await push(me, [projectOp('proj_ret_work001', 'from B', { action: 'update', baseRevision: created.revision })])
    const [conflict] = await push(me, [projectOp('proj_ret_work001', 'from A (stale)', { action: 'update', baseRevision: created.revision })])
    expect(conflict.status).toBe('conflict')
    await push(me, [
      { opId: randomUUID(), entity: 'lessonProgress', entityId: 'AI-N-U1', action: 'update', clientRevision: 1, payload: { unitId: 'AI-N-U1', correct: 3, total: 3 } },
      { opId: randomUUID(), entity: 'dataset', entityId: 'ds_ret_kept0001', action: 'create', clientRevision: 1, payload: { name: 'Fruit', columns: [{ name: 'w', kind: 'number' }], rows: [{ w: 1 }], features: ['w'] } },
    ])
    const counts = async () => Promise.all([t.prisma.project.count(), t.prisma.projectVersion.count(), t.prisma.lessonProgress.count(), t.prisma.dataset.count(), t.prisma.userAchievement.count(), t.prisma.activityDay.count()])
    const before = await counts()
    await age(400)
    const report = await retention.runOnce({ now: new Date(Date.now() + 400 * DAY) })
    expect(report.failed).toEqual([])
    expect(await counts()).toEqual(before)
    expect(await t.prisma.projectVersion.findUnique({ where: { id: conflict.conflictVersionId! } })).toMatchObject({ kind: 'conflict' })
    // And the learner's XP is what it was.
    expect((await t.http().get(`${A}/progress/me`).set(me.auth)).body.xp).toBe(35)
  })

  test('a dry run counts and deletes nothing', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_ret_dry0001', 'x')])
    await age(40)
    const report = await retention.runOnce({ dryRun: true })
    expect(report).toMatchObject({ dryRun: true, syncFeed: { deleted: 1 }, syncOperations: { deleted: 1 } })
    expect([await t.prisma.syncChange.count(), await t.prisma.syncOperation.count(), await t.prisma.syncFeedState.count()]).toEqual([1, 1, 0])
  })

  test('a failing step is reported and the other steps still run', async () => {
    const me = await register(t, 'keza')
    await push(me, [projectOp('proj_ret_fail001', 'x')])
    await age(40)
    const spy = jest.spyOn(t.prisma.syncOperation, 'deleteMany').mockRejectedValueOnce(new Error('database went away'))
    try {
      const report = await retention.runOnce()
      expect(report.failed).toEqual([{ step: 'syncOperations', error: 'Error' }])
      expect(report.syncFeed!.deleted).toBe(1)
      expect(report.idempotencyKeys).toBeDefined()
    } finally {
      spy.mockRestore()
    }
    expect((await retention.runOnce()).syncOperations!.deleted).toBe(1) // the next run catches up
  })

  test('empty error messages still produce a useful safe error identifier', async () => {
    const spy = jest.spyOn(t.prisma.syncOperation, 'deleteMany').mockRejectedValueOnce(Object.assign(new Error('secret-bearing database detail'), { code: 'P2021' }))
    try {
      const report = await retention.runOnce()
      expect(report.failed).toEqual([{ step: 'syncOperations', error: 'Error (P2021)' }])
      expect(JSON.stringify(report)).not.toContain('secret-bearing database detail')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('REST Idempotency-Key retention (24 hours)', () => {
  test('keys younger than 24 h are kept and still answer repeats; older ones are deleted', async () => {
    const me = await register(t, 'keza')
    const key = randomUUID()
    const lesson = () => t.http().put(`${A}/progress/lessons/AI-N-U2`).set(me.auth).set('Idempotency-Key', key).send({ correct: 1, total: 1 })
    const once = await lesson()
    await t.prisma.idempotencyKey.create({ data: { userId: me.id, key: 'old-key', method: 'PUT', path: '/progress/lessons/AI-N-U1', status: 200, response: {} } })
    await t.prisma.idempotencyKey.create({ data: { userId: me.id, key: 'edge-key', method: 'PUT', path: '/progress/lessons/AI-N-U1', status: 200, response: {} } })
    const now = new Date()
    await t.prisma.idempotencyKey.update({ where: { userId_key: { userId: me.id, key } }, data: { createdAt: new Date(now.getTime() - 23 * HOUR) } })
    await t.prisma.idempotencyKey.update({ where: { userId_key: { userId: me.id, key: 'edge-key' } }, data: { createdAt: new Date(now.getTime() - 24 * HOUR) } })
    await t.prisma.idempotencyKey.update({ where: { userId_key: { userId: me.id, key: 'old-key' } }, data: { createdAt: new Date(now.getTime() - 24 * HOUR - 1) } })

    const report = await retention.runOnce({ now })
    expect(report.idempotencyKeys!.deleted).toBe(1)
    expect((await t.prisma.idempotencyKey.findMany()).map((k) => k.key).sort()).toEqual(['edge-key', key].sort())
    // The kept key still makes a repeat count once.
    const twice = await lesson()
    expect(twice.body).toEqual(once.body)
    expect(twice.body.attempts).toBe(1)
  })
})

describe('configuration', () => {
  const base = { NODE_ENV: 'development', DATABASE_URL: 'postgresql://x@localhost/db', JWT_ACCESS_SECRET: 'x'.repeat(40) }
  test('defaults: hourly schedule (off in tests), 30 days, 24 hours', () => {
    expect(loadConfig({ ...base })).toMatchObject({ retentionIntervalMinutes: 60, syncRetentionDays: 30, idempotencyRetentionHours: 24 })
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).retentionIntervalMinutes).toBe(0)
    expect(loadConfig({ ...base, RETENTION_INTERVAL_MINUTES: '0' }).retentionIntervalMinutes).toBe(0)
  })
  test('the documented windows cannot be shortened', () => {
    expect(() => loadConfig({ ...base, SYNC_RETENTION_DAYS: '29' })).toThrow(/SYNC_RETENTION_DAYS/)
    expect(() => loadConfig({ ...base, IDEMPOTENCY_RETENTION_HOURS: '23' })).toThrow(/IDEMPOTENCY_RETENTION_HOURS/)
    expect(loadConfig({ ...base, SYNC_RETENTION_DAYS: '45' }).syncRetentionDays).toBe(45)
  })
})
