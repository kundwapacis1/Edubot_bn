// Phase 5.4 WP-8 — controlled reporting benchmark (T5.4-7). NOT part of `npm test` (the file name does not match the
// spec pattern). Run it on the isolated test database only:
//
//   npx jest --runInBand --testRegex "test/bench/reports-bench\.ts$" --testTimeout 3600000
//
// It wipes edubot_test, seeds a deterministic organization (default: 2,000 learners, 80 classes, 40 teachers, 400
// assignments, ~6,000 hand-ins, ~40,000 activity days), then times every report endpoint over HTTP (the real Nest app,
// validation, authorization and JSON/CSV serialization included): 3 warm-up and 20 measured requests each; p50, p95 and
// max. When BENCH_PG_LOG points at the cluster's log file and the cluster logs statements (log_statement=all), it also
// counts the SQL statements of one request per endpoint, at two dataset sizes, to show the count does not grow with
// the number of classes or learners. BENCH_OUT=<file> writes the results as JSON.
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { register, testApp, wipe, type Account, type TestApp } from '../helpers'

jest.setTimeout(3_600_000)

const DAY = 86_400_000
const iso = (d: Date) => d.toISOString().slice(0, 10)
const today = new Date()
const FROM = iso(new Date(today.getTime() - 29 * DAY))
const TO = iso(today)

interface Size { learners: number; classes: number; teachers: number }

/** A deterministic dataset (no randomness: every count is reproducible). */
async function seed(t: TestApp, size: Size, admin: Account, teacher: Account, orgId: string) {
  const p = t.prisma
  const batch = async <T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>) => { for (let i = 0; i < rows.length; i += 5000) await insert(rows.slice(i, i + 5000)) }
  const teacherIds = Array.from({ length: size.teachers }, (_, i) => `usr_bt_${i}`)
  await p.user.createMany({ data: teacherIds.map((id, i) => ({ id, displayName: `Teacher ${String(i).padStart(3, '0')}`, username: `bt_${i}_${size.learners}`, color: '#2563EB', role: 'teacher' as const })) })
  await p.membership.createMany({ data: teacherIds.map((userId, i) => ({ id: `mem_bt_${i}`, organizationId: orgId, userId, role: 'teacher' as const })) })
  const classIds = Array.from({ length: size.classes }, (_, i) => `cls_b_${i}`)
  await p.classRoom.createMany({ data: classIds.map((id, i) => ({ id, organizationId: orgId, name: `Class ${String(i).padStart(3, '0')}`, joinCode: `B${size.learners}X${i}`.slice(0, 12), archivedAt: i % 10 === 9 ? new Date(today.getTime() - 5 * DAY) : null })) })
  await p.classTeacher.createMany({ data: [
    ...classIds.map((classId, i) => ({ classId, userId: teacherIds[i % size.teachers] })),
    { classId: classIds[0], userId: admin.id }, { classId: classIds[0], userId: teacher.id }, { classId: classIds[1], userId: teacher.id },
  ] })
  const learnerIds = Array.from({ length: size.learners }, (_, i) => `usr_bl_${i}`)
  await batch(learnerIds.map((id, i) => ({ id, displayName: `Learner ${String(i).padStart(5, '0')}`, color: '#14B8A6' })), (c) => p.user.createMany({ data: c }))
  // Memberships: students, except 1 % promoted to teacher and 0.5 % with no membership (data quality).
  await batch(learnerIds.filter((_, i) => i % 200 !== 7).map((userId, i) => ({ id: `mem_bl_${userId}`, organizationId: orgId, userId, role: (i % 100 === 3 ? 'teacher' : 'student') as 'teacher' | 'student' })), (c) => p.membership.createMany({ data: c }))
  // Enrollments: every learner in class i % classes; 10 % also in the next class; 5 % with an ended earlier class.
  const enrollments: { id: string; classId: string; userId: string; leftAt: Date | null; createdAt: Date }[] = []
  learnerIds.forEach((userId, i) => {
    const home = i % size.classes
    enrollments.push({ id: `enr_${i}_a`, classId: classIds[home], userId, leftAt: null, createdAt: new Date(today.getTime() - 90 * DAY) })
    if (i % 10 === 1) enrollments.push({ id: `enr_${i}_b`, classId: classIds[(home + 1) % size.classes], userId, leftAt: null, createdAt: new Date(today.getTime() - 60 * DAY) })
    if (i % 20 === 2) enrollments.push({ id: `enr_${i}_c`, classId: classIds[(home + 2) % size.classes], userId, leftAt: new Date(today.getTime() - 30 * DAY), createdAt: new Date(today.getTime() - 120 * DAY) })
  })
  await batch(enrollments, (c) => p.enrollment.createMany({ data: c }))
  // 5 assignments per class over the last 60 days; 10 % archived.
  const assignments = classIds.flatMap((classId, ci) => Array.from({ length: 5 }, (_, k) => ({ id: `asg_${ci}_${k}`, classId, organizationId: orgId, title: `Assignment ${k}`, createdById: teacherIds[ci % size.teachers], createdAt: new Date(today.getTime() - (k * 12 + (ci % 7)) * DAY), archivedAt: k === 4 && ci % 2 === 0 ? new Date(today.getTime() - DAY) : null })))
  await batch(assignments, (c) => p.assignment.createMany({ data: c }))
  // Hand-ins: 3 in 5 of each learner's assignment pairs in the home class; half of them reviewed. 10 % of the learners
  // also hand one project in to their second class too (class ambiguous).
  const projects: object[] = []
  const versions: object[] = []
  const submissions: object[] = []
  learnerIds.forEach((userId, i) => {
    const ci = i % size.classes
    for (let k = 0; k < 5; k++) {
      if ((i + k) % 5 >= 3) continue
      const id = `${i}_${k}`
      const at = new Date(today.getTime() - ((i + k * 7) % 50) * DAY - 3_600_000)
      projects.push({ id: `prj_${id}`, ownerId: userId, organizationId: orgId, classId: classIds[ci], assignmentId: `asg_${ci}_${k}`, name: `Work ${id}`, type: 'programming' as const, createdAt: at })
      versions.push({ id: `ver_${id}`, projectId: `prj_${id}`, number: 1, kind: 'submission' as const, content: {}, createdById: userId, createdAt: at })
      const reviewed = (i + k) % 2 === 0
      submissions.push({ id: `sub_${id}`, classId: classIds[ci], organizationId: orgId, assignmentId: `asg_${ci}_${k}`, projectId: `prj_${id}`, versionId: `ver_${id}`, ownerId: userId, status: reviewed ? 'reviewed' as const : 'submitted' as const, submittedAt: at, reviewedAt: reviewed ? new Date(at.getTime() + DAY) : null, reviewedById: reviewed ? teacherIds[ci % size.teachers] : null })
      if (k === 0 && i % 10 === 1) submissions.push({ id: `sub_${id}_x`, classId: classIds[(ci + 1) % size.classes], organizationId: orgId, assignmentId: null, projectId: `prj_${id}`, versionId: `ver_${id}`, ownerId: userId, status: 'submitted' as const, submittedAt: at })
    }
  })
  await batch(projects, (c) => p.project.createMany({ data: c as never }))
  await batch(versions, (c) => p.projectVersion.createMany({ data: c as never }))
  await batch(submissions, (c) => p.submission.createMany({ data: c as never }))
  // Activity: each learner on 20 of the last 60 days; 5 lessons each.
  const days: { userId: string; day: string }[] = []
  learnerIds.forEach((userId, i) => { for (let d = 0; d < 60; d++) if ((i + d) % 3 === 0) days.push({ userId, day: iso(new Date(today.getTime() - d * DAY)) }) })
  await batch(days, (c) => p.activityDay.createMany({ data: c }))
  const lessons = learnerIds.flatMap((userId, i) => Array.from({ length: 5 }, (_, k) => ({ userId, unitId: `u-${k}`, completedAt: new Date(today.getTime() - ((i + k) % 40) * DAY), correct: 3, total: 4, mastery: 'developing' as const, xp: 35 })))
  await batch(lessons, (c) => p.lessonProgress.createMany({ data: c }))
  return { learnerIds, classIds, counts: { learners: size.learners, classes: size.classes, teachers: size.teachers + 2, enrollments: enrollments.length, assignments: assignments.length, submissions: submissions.length, versions: versions.length, activityDays: days.length, lessons: lessons.length } }
}

const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]

/**
 * Statement count of one request (BENCH_PG_LOG = the isolated test cluster's log file). Statement logging is switched
 * on for this one request only (ALTER SYSTEM on the test cluster, reset straight after), and the statements logged
 * strictly between two marker queries are counted.
 */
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

async function measure(t: TestApp, who: Account, path: string, n = 20) {
  const call = async () => { const r = await t.http().get(`/api/v1${path}`).set(who.auth); if (r.status !== 200) throw new Error(`${path} → ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); return r }
  for (let i = 0; i < 3; i++) await call()
  const times: number[] = []
  let bytes = 0
  for (let i = 0; i < n; i++) {
    const s = process.hrtime.bigint()
    const r = await call()
    times.push(Number(process.hrtime.bigint() - s) / 1e6)
    bytes = (r.text ?? JSON.stringify(r.body)).length
  }
  times.sort((a, b) => a - b)
  return { p50: Math.round(pct(times, 0.5)), p95: Math.round(pct(times, 0.95)), max: Math.round(times[times.length - 1]), n, bytes, statements: await countStatements(t, call) }
}

test('reporting benchmark (controlled dataset)', async () => {
  const t = await testApp()
  const results: Record<string, unknown> = { environment: { node: process.version, platform: `${process.platform} ${process.arch}`, cpus: (await import('node:os')).cpus().length, cpuModel: (await import('node:os')).cpus()[0]?.model, totalMemGb: Math.round((await import('node:os')).totalmem() / 1e9 * 10) / 10, postgres: (await t.prisma.$queryRaw<{ v: string }[]>`SELECT version() AS v`)[0].v, startedAt: new Date().toISOString() } }
  try {
    for (const size of [{ learners: 500, classes: 20, teachers: 10 }, { learners: 2000, classes: 80, teachers: 40 }]) {
      await wipe(t.prisma)
      const admin = await register(t, 'bench_admin', 'teacher')
      const org = (await t.http().post('/api/v1/organizations').set(admin.auth).send({ name: 'Bench school', type: 'school' })).body
      const teacher = await register(t, 'bench_teacher', 'teacher')
      await t.http().post(`/api/v1/organizations/${org.id}/members`).set(admin.auth).send({ login: 'bench_teacher', role: 'teacher' })
      const pa = await register(t, 'bench_platform', 'teacher')
      await t.prisma.user.update({ where: { id: pa.id }, data: { role: 'platform_admin' } })
      const s0 = Date.now()
      const data = await seed(t, size, admin, teacher, org.id)
      await t.prisma.$executeRawUnsafe('ANALYZE')
      const q = `from=${FROM}&to=${TO}`
      const base = `/organizations/${org.id}/reports`
      const endpoints: [string, Account, string][] = [
        ['admin summary', admin, `${base}/summary?${q}`],
        ['admin summary archived=exclude', admin, `${base}/summary?${q}&archived=exclude`],
        ['admin classes (page of 50)', admin, `${base}/classes?${q}&limit=50`],
        ['admin classes (page of 200)', admin, `${base}/classes?${q}&limit=200`],
        ['admin learners (page of 50)', admin, `${base}/learners?${q}&limit=50`],
        ['admin learners (page of 200)', admin, `${base}/learners?${q}&limit=200`],
        ['admin learner detail', admin, `${base}/learners/${data.learnerIds[11]}?${q}`],
        ['admin teachers (page of 50)', admin, `${base}/teachers?${q}&limit=50`],
        ['teacher summary (2 classes)', teacher, `${base}/summary?${q}`],
        ['teacher classes', teacher, `${base}/classes?${q}`],
        ['teacher learners', teacher, `${base}/learners?${q}`],
        ['platform summary (aggregate)', pa, `${base}/summary?${q}`],
        ['platform teachers (totals)', pa, `${base}/teachers?${q}`],
        ['admin export summary (CSV)', admin, `${base}/export?reportType=summary&${q}`],
        ['admin export classes (CSV, all rows)', admin, `${base}/export?reportType=classes&${q}`],
        ['admin export learners (CSV, all rows)', admin, `${base}/export?reportType=learners&${q}`],
      ]
      const rows: Record<string, unknown> = {}
      for (const [name, who, path] of endpoints) rows[name] = await measure(t, who, path)
      // Query plans of the heaviest statements (EXPLAIN ANALYZE on the test database).
      const plan = async (sql: string) => (await t.prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`)).map((r) => r['QUERY PLAN']).join('\n')
      const ids = data.classIds.map((c) => `'${c}'`).join(',')
      const learnerList = data.learnerIds.map((c) => `'${c}'`).join(',')
      const plans = size.learners === 2000 ? {
        enrollmentsInScope: await plan(`SELECT e."userId", e."classId", e."leftAt" FROM "Enrollment" e WHERE e."classId" IN (${ids})`),
        submissionsInScope: await plan(`SELECT DISTINCT s."projectId" FROM "Submission" s WHERE s."classId" IN (${ids})`),
        activityInPeriod: await plan(`SELECT DISTINCT a."userId" FROM "ActivityDay" a WHERE a."userId" IN (${learnerList}) AND a.day >= '${FROM}' AND a.day <= '${TO}'`),
        versionsInPeriod: await plan(`SELECT v."projectId" FROM "ProjectVersion" v WHERE v."projectId" IN (SELECT DISTINCT "projectId" FROM "Submission" WHERE "classId" IN (${ids})) AND v.kind = 'submission' AND v."createdAt" >= now() - interval '30 days'`),
      } : undefined
      results[`${size.learners} learners / ${size.classes} classes`] = { seedSeconds: Math.round((Date.now() - s0) / 100) / 10, dataset: data.counts, endpoints: rows, plans }
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({ size, dataset: data.counts, endpoints: rows }, null, 1))
    }
  } finally {
    results.finishedAt = new Date().toISOString()
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
    await wipe(t.prisma)
    await t.close()
  }
})
