// Phase 5.5 WP-6 — controlled audit-viewer benchmark (plan revision 4, §10.3; D5.5-11). NOT part of `npm test` (the file
// name does not match the spec pattern). Run it on the isolated test database only:
//
//   npx jest --runInBand --testRegex "test/bench/audit-bench\.ts$" --testTimeout 3600000
//
// It wipes edubot_test and seeds a deterministic dataset:
//   • organization A: 2,000 learners, 80 classes and 250,000 audit events over the last 365 days — about 240,000
//     EXCLUDED learner classroom sign-ins (auth.class_login / _failed, D5.5-5) and 2,000 excluded learner project
//     events (D5.5-6) left in the underlying table on purpose, and about 8,000 SHOWN (allow-listed) events;
//   • 1,000,000 events in 50 other organizations;
//   • organization C: exactly 50,000 shown events (the export cap);
//   • organization S: 1,000 events (a small organization, to compare statement counts).
// Then it times the viewer over HTTP (the real Nest app: validation, authorization, serialization): 3 warm-up and N
// measured requests each; p50, p95, max. With BENCH_PG_LOG (the cluster's log file) it counts the SQL statements of one
// request per endpoint. BENCH_OUT=<file> writes the results as JSON. Every export uses a new Idempotency-Key, so each
// creates one audit.exported event (part of the measured work).
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { register, testApp, wipe, type Account, type TestApp } from '../helpers'

jest.setTimeout(3_600_000)

const DAY = 86_400_000
const iso = (d: Date) => d.toISOString().slice(0, 10)
const now = new Date()
const TODAY = iso(now)
const FROM30 = iso(new Date(now.getTime() - 29 * DAY))
const FROM366 = iso(new Date(now.getTime() - 365 * DAY))

const SHOWN = ['enrollment.joined', 'class.code_rotated', 'credential.reset', 'learner.created', 'membership.added', 'class.archived', 'class.restored', 'enrollment.removed'] as const

async function insert(t: TestApp, rows: object[]) {
  for (let i = 0; i < rows.length; i += 10_000) await t.prisma.auditEvent.createMany({ data: rows.slice(i, i + 10_000) as never })
}

async function seed(t: TestApp, admin: Account, orgA: string) {
  const p = t.prisma
  const learners = Array.from({ length: 2000 }, (_, i) => `usr_bl_${i}`)
  for (let i = 0; i < learners.length; i += 1000) await p.user.createMany({ data: learners.slice(i, i + 1000).map((id, j) => ({ id, displayName: `Learner ${String(i + j).padStart(5, '0')}`, color: '#14B8A6' })) })
  await p.membership.createMany({ data: learners.map((userId, i) => ({ id: `mem_bl_${i}`, organizationId: orgA, userId, role: 'student' as const })) })
  const classes = Array.from({ length: 80 }, (_, i) => `cls_b_${i}`)
  await p.classRoom.createMany({ data: classes.map((id, i) => ({ id, organizationId: orgA, name: `Class ${String(i).padStart(3, '0')}`, joinCode: `AB${String(i).padStart(4, '0')}` })) })
  let k = 0
  const id = () => `aud_b${String(k++).padStart(10, '0')}`
  // A: 240,000 excluded sign-ins + 2,000 excluded project events + 8,000 shown events, spread over 365 days.
  const span = 365 * DAY
  const at = (i: number, total: number) => new Date(now.getTime() - Math.floor(((i + 0.5) / total) * span))
  const excluded = Array.from({ length: 240_000 }, (_, i) => ({ id: id(), actorId: learners[i % 2000], action: i % 20 === 0 ? 'auth.class_login_failed' : 'auth.class_login', entity: 'class', entityId: classes[i % 80], organizationId: orgA, ipHash: 'a'.repeat(32), at: at(i, 240_000) }))
  await insert(t, excluded)
  await insert(t, Array.from({ length: 2000 }, (_, i) => ({ id: id(), actorId: learners[i % 2000], action: i % 2 ? 'project.deleted' : 'project.visibility', entity: 'project', entityId: `proj_${i}`, organizationId: orgA, at: at(i, 2000) })))
  const shown = Array.from({ length: 8000 }, (_, i) => {
    const action = SHOWN[i % SHOWN.length]
    const learner = learners[i % 2000]
    const cls = classes[i % 80]
    const user = action.startsWith('enrollment.') || action === 'credential.reset' || action === 'learner.created'
    return { id: id(), actorId: action === 'enrollment.joined' ? learner : admin.id, action, entity: user ? 'user' : action === 'membership.added' ? 'membership' : 'class', entityId: user ? learner : action === 'membership.added' ? `mem_bl_${i % 2000}` : cls, relatedEntityId: action.startsWith('enrollment.') ? cls : action === 'membership.added' ? learner : action.startsWith('class.') ? orgA : null, organizationId: orgA, at: at(i, 8000) }
  })
  await insert(t, shown)
  // 1,000,000 events in 50 other organizations (ids only; the column has no foreign key).
  for (let o = 0; o < 50; o++) {
    await insert(t, Array.from({ length: 20_000 }, (_, i) => ({ id: id(), actorId: learners[i % 2000], action: i % 4 ? 'auth.class_login' : 'class.code_rotated', entity: 'class', entityId: `cls_o${o}`, relatedEntityId: `org_bench_${o}`, organizationId: `org_bench_${o}`, at: at(i, 20_000) })))
  }
  return { learners, classes, events: { orgA: 250_000, excluded: 242_000, shown: 8000, others: 1_000_000 } }
}

const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]

async function countStatements(t: TestApp, run: () => Promise<unknown>): Promise<number | null> {
  const log = process.env.BENCH_PG_LOG
  if (!log) return null
  const db = (await t.prisma.$queryRaw<{ d: string }[]>`SELECT current_database() AS d`)[0].d
  if (!db.endsWith('_test')) throw new Error(`refusing to change logging on ${db}`)
  const pause = () => new Promise((r) => setTimeout(r, 400))
  const marker = `bench_${Date.now()}_${Math.random().toString(36).slice(2)}`
  await t.prisma.$executeRawUnsafe(`ALTER SYSTEM SET log_statement = 'all'`)
  await t.prisma.$queryRawUnsafe('SELECT pg_reload_conf()')
  await pause()
  try {
    await t.prisma.$queryRawUnsafe(`SELECT '${marker}_start'`)
    await run()
    await t.prisma.$queryRawUnsafe(`SELECT '${marker}_end'`)
  } finally {
    await t.prisma.$executeRawUnsafe('ALTER SYSTEM RESET log_statement')
    await t.prisma.$queryRawUnsafe('SELECT pg_reload_conf()')
    await pause()
  }
  const size = statSync(log).size
  const lines = readFileSync(log, 'utf8').slice(Math.max(0, size - 30_000_000)).split('\n')
  const start = lines.findIndex((l) => l.includes(`${marker}_start`))
  const end = lines.findIndex((l) => l.includes(`${marker}_end`))
  if (start < 0 || end < 0) return null
  return lines.slice(start + 1, end).filter((l) => /LOG:\s+(statement|execute [^:]*):/.test(l) && !/:\s*(BEGIN|COMMIT|DEALLOCATE|SELECT pg_reload_conf)/.test(l)).length
}

let keyN = 0
async function measure(t: TestApp, who: Account, path: string | (() => string), n = 20, opts: { export?: boolean } = {}) {
  const call = async () => {
    const p = typeof path === 'string' ? path : path()
    const r = t.http().get(`/api/v1${p}`).set(who.auth)
    if (opts.export) r.set('Idempotency-Key', `bench-${++keyN}`)
    const res = await r
    if (res.status !== 200) throw new Error(`${p} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`)
    return res
  }
  for (let i = 0; i < 3; i++) await call()
  const times: number[] = []
  let bytes = 0
  let peakRssMb = 0
  for (let i = 0; i < n; i++) {
    const before = process.memoryUsage().rss
    let peak = before
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 5)
    const s = process.hrtime.bigint()
    const r = await call()
    times.push(Number(process.hrtime.bigint() - s) / 1e6)
    clearInterval(sampler)
    peakRssMb = Math.max(peakRssMb, Math.round((peak - before) / 1e6))
    bytes = (r.text ?? JSON.stringify(r.body)).length
  }
  times.sort((a, b) => a - b)
  return { p50: Math.round(pct(times, 0.5)), p95: Math.round(pct(times, 0.95)), max: Math.round(times[times.length - 1]), n, warmUp: 3, bytes, ...(opts.export ? { peakRssGrowthMb: peakRssMb } : {}), statements: await countStatements(t, call) }
}

test('audit viewer benchmark (controlled dataset)', async () => {
  const t = await testApp()
  const results: Record<string, unknown> = { environment: { node: process.version, platform: `${process.platform} ${process.arch}`, cpus: cpus().length, cpuModel: cpus()[0]?.model, totalMemGb: Math.round((totalmem() / 1e9) * 10) / 10, postgres: (await t.prisma.$queryRaw<{ v: string }[]>`SELECT version() AS v`)[0].v, startedAt: new Date().toISOString() } }
  try {
    await wipe(t.prisma)
    const admin = await register(t, 'bench_admin', 'teacher')
    const orgA = (await t.http().post('/api/v1/organizations').set(admin.auth).send({ name: 'Bench school', type: 'school' })).body.id as string
    const orgC = (await t.http().post('/api/v1/organizations').set(admin.auth).send({ name: 'Cap school', type: 'school' })).body.id as string
    const orgS = (await t.http().post('/api/v1/organizations').set(admin.auth).send({ name: 'Small school', type: 'school' })).body.id as string
    const s0 = Date.now()
    const data = await seed(t, admin, orgA)
    await insert(t, Array.from({ length: 50_000 }, (_, i) => ({ id: `aud_c${String(i).padStart(8, '0')}`, actorId: admin.id, action: 'class.code_rotated', entity: 'class', entityId: 'cls_cap', relatedEntityId: orgC, organizationId: orgC, at: new Date(now.getTime() - Math.floor(((i + 0.5) / 50_000) * 300 * DAY)) })))
    await insert(t, Array.from({ length: 1000 }, (_, i) => ({ id: `aud_s${String(i).padStart(8, '0')}`, actorId: admin.id, action: i % 2 ? 'auth.class_login' : 'class.code_rotated', entity: 'class', entityId: 'cls_small', relatedEntityId: orgS, organizationId: orgS, at: new Date(now.getTime() - Math.floor(((i + 0.5) / 1000) * 300 * DAY)) })))
    await t.prisma.$executeRawUnsafe('ANALYZE')
    const seedSeconds = Math.round((Date.now() - s0) / 100) / 10
    const total = (await t.prisma.auditEvent.count())
    const base = `/organizations/${orgA}/audit`
    const q30 = `from=${FROM30}&to=${TODAY}`
    const q366 = `from=${FROM366}&to=${TODAY}`
    // The last page of a 366-day range (keyset): walk the cursors once, then time that page.
    let cursor: string | null = null
    let lastPath = ''
    for (let page = 0; page < 1000; page++) {
      const path: string = `${base}?${q366}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const next: string | null = (await t.http().get(`/api/v1${path}`).set(admin.auth)).body.nextCursor ?? null
      lastPath = path
      if (!next) break
      cursor = next
    }
    const shownId = (await t.prisma.auditEvent.findFirst({ where: { organizationId: orgA, action: 'enrollment.removed' }, orderBy: { at: 'desc' } }))!.id
    const endpoints: Record<string, unknown> = {
      'list: page of 50, default period (30 days), no filter': await measure(t, admin, `${base}?${q30}&limit=50`),
      'list: page of 200, 366 days, category filter': await measure(t, admin, `${base}?${q366}&limit=200&category=enrollment`),
      'list: page of 200, 366 days, action filter': await measure(t, admin, `${base}?${q366}&limit=200&action=credential.reset`),
      'list: page of 200, 366 days, no filter': await measure(t, admin, `${base}?${q366}&limit=200`),
      'list: subject filter (one learner), 366 days': await measure(t, admin, `${base}?${q366}&limit=200&subjectId=${data.learners[11]}`),
      'list: subject filter (one class), 366 days': await measure(t, admin, `${base}?${q366}&limit=200&subjectId=${data.classes[7]}`),
      'list: actor filter (one learner), 366 days': await measure(t, admin, `${base}?${q366}&limit=200&actorId=${data.learners[11]}`),
      'list: LAST page of 200, 366 days (keyset)': await measure(t, admin, lastPath),
      'detail': await measure(t, admin, `${base}/${shownId}`),
      'list: small organization (1,000 events), page of 50': await measure(t, admin, `/organizations/${orgS}/audit?${q366}&limit=50`),
      'export: default period (30 days)': await measure(t, admin, `${base}/export?${q30}`, 20, { export: true }),
      'export: 366 days (all shown events)': await measure(t, admin, `${base}/export?${q366}`, 10, { export: true }),
      // Exactly the cap: the 50,000 seeded class events (the category filter leaves out organization.created and the
      // audit.exported events that every measured export adds — without it the second request would hold 50,001: 422).
      'export: 50,000 events (the cap), 366 days': await measure(t, admin, `/organizations/${orgC}/audit/export?${q366}&category=classes`, 5, { export: true }),
    }
    // Above the cap: one request, expected 422 before any byte (no event).
    const over = await t.http().get(`/api/v1/organizations/${orgC}/audit/export?${q366}`).set(admin.auth).set('Idempotency-Key', 'bench-over')
    results.overCap = { status: over.status, code: over.body?.error?.code ?? null }
    const plans = {
      listDefault: (await t.prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM "AuditEvent" WHERE "organizationId" = '${orgA}' AND at >= now() - interval '366 days' AND action IN ('enrollment.joined','class.code_rotated','credential.reset','learner.created','membership.added','class.archived','class.restored','enrollment.removed','audit.exported') ORDER BY at DESC, id DESC LIMIT 201`)).map((r) => r['QUERY PLAN']).join('\n'),
    }
    results.dataset = { seedSeconds, totalEvents: total, orgA: data.events, orgC: 50_000, orgS: 1000, learners: 2000, classes: 80 }
    results.endpoints = endpoints
    results.plans = plans
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ dataset: results.dataset, endpoints }, null, 1))
  } finally {
    results.finishedAt = new Date().toISOString()
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
    await wipe(t.prisma)
    await t.close()
  }
})
