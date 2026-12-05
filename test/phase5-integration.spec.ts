// Phase 5.6 — Phase 5 integration acceptance (backend). One realistic administrative workflow across 5.1–5.5 through the
// real API, with fictional people only, checking that management, lifecycle, reports and the audit log agree with each
// other at every step, and that the combined authorization boundaries hold (teacher ≠ admin, platform oversight
// aggregate-only and without audit access, learners and other organizations refused, membership changes take effect).
// Runs only on the temporary local test database created by the test runner.
import { register, student, testApp, wipe, type Account, type TestApp } from './helpers'
import { asUser, platformAdmin } from './reports-fixture'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const today = () => new Date().toISOString().slice(0, 10)
type Ev = { action: string; actor: { kind: string; displayName: string | null }; subject: { label: string | null }; related: { label: string | null } | null; description: string; id: string }

test('a two-teacher school from creation to audit export: lifecycle, reports and audit agree; boundaries hold', async () => {
  const as = (who: Account) => asUser(t, who)
  const auditOf = async (org: string, q = '') => (await as(ines).get(`/organizations/${org}/audit?limit=200${q}`)).body.items as Ev[]
  const actions = async (org: string) => (await auditOf(org)).map((e) => e.action)

  // 1. Create an organization (its creator becomes its admin).
  const ines = await register(t, 'ines', 'teacher')
  const created = await as(ines).post('/organizations', { name: 'Hillside Academy', type: 'school' })
  expect(created.status).toBe(201)
  const org = created.body.id as string

  // 2. Verify the organization's integrity rules (Phase 5.1): the last admin cannot be demoted or leave.
  expect((await as(ines).post(`/organizations/${org}/members`, { login: 'ines', role: 'teacher' })).status).toBe(409)
  expect((await as(ines).del(`/organizations/${org}/members/${ines.id}`)).status).toBe(409)
  expect(await t.prisma.membership.count({ where: { organizationId: org, role: 'admin' } })).toBe(1)

  // 3. Settings and time zone (Phase 5.2, 5.4): N1 records the change without its values.
  expect((await as(ines).patch(`/organizations/${org}`, { name: 'Hillside STEM Academy', timeZone: 'Africa/Kigali' })).status).toBe(200)
  expect((await as(ines).get(`/organizations/${org}`)).body.timeZone).toBe('Africa/Kigali')

  // 4–5. Teachers, classes, co-teaching, import, self-joins (Phase 5.1–5.3).
  const tom = await register(t, 'tom', 'teacher')
  expect((await as(ines).post(`/organizations/${org}/members`, { login: 'tom', role: 'teacher' })).status).toBe(201)
  const classA = (await as(ines).post('/classes', { organizationId: org, name: 'Class A' })).body
  const classB = (await as(tom).post('/classes', { organizationId: org, name: 'Class B' })).body
  expect((await as(ines).post(`/classes/${classA.id}/teachers`, { userId: tom.id })).status).toBe(204)
  const imported = await as(ines).post(`/classes/${classA.id}/students/import`, { csv: 'name,username\nAmani K,amani.k\nUwase G,uwase.g\n', importKey: 'p56-import-0001' })
  expect([imported.status, imported.body.counts.created]).toEqual([201, 2])
  const kid = await student(t, 'kid', classA.joinCode)
  const bea = await student(t, 'bea', classB.joinCode)
  // Staff accounts are never learners (D5.3-10).
  expect((await as(tom).post('/classes/join', { code: classB.joinCode })).body).toMatchObject({ joined: false })
  expect(await t.prisma.enrollment.count({ where: { userId: tom.id } })).toBe(0)
  // A concurrent double join of one learner: one enrollment, one event.
  const kid2 = await register(t, 'kid2')
  const joins = await Promise.all([as(kid2).post('/classes/join', { code: classA.joinCode }), as(kid2).post('/classes/join', { code: classA.joinCode })])
  expect(joins.map((j) => j.status).every((s) => s === 200)).toBe(true)
  expect(joins.filter((j) => j.body.joined === true)).toHaveLength(1)
  expect(await t.prisma.enrollment.count({ where: { userId: kid2.id, leftAt: null } })).toBe(1)
  // Work that must outlive a removal: bea hands in an assignment of class B.
  const asg = (await as(tom).post('/assignments', { classId: classB.id, title: 'Bridge design', projectType: 'programming' })).body
  const beaProject = (await as(bea).post(`/assignments/${asg.id}/start`)).body
  expect((await as(bea).post(`/assignments/${asg.id}/submissions`, { projectId: beaProject.id })).status).toBe(201)

  // 6. Transfer kid A → B.
  expect((await as(ines).post(`/classes/${classA.id}/students/${kid.id}/transfer`, { toClassId: classB.id })).status).toBeLessThan(300)
  // 7. Archive and restore class B (admin only; restrictions while archived).
  expect((await as(tom).patch(`/classes/${classB.id}`, { archived: true })).status).toBe(403)
  expect((await as(ines).patch(`/classes/${classB.id}`, { archived: true })).status).toBe(200)
  const late = await register(t, 'late')
  expect((await as(late).post('/classes/join', { code: classB.joinCode })).status).toBe(404)
  expect((await as(ines).post(`/classes/${classB.id}/join-code`)).status).toBe(409)
  const archivedSummary = (await as(ines).get(`/organizations/${org}/reports/summary?from=${today()}&to=${today()}`)).body
  expect(archivedSummary.classes).toEqual({ total: 2, active: 1, archived: 1 }) // archived: history yes, active statistics no
  expect((await as(ines).patch(`/classes/${classB.id}`, { archived: false })).status).toBe(200)

  // 8. Remove a member: bea leaves the organization's classes (N3) and loses access at once.
  expect((await as(ines).del(`/organizations/${org}/members/${bea.id}`)).status).toBe(204)
  expect((await as(bea).get(`/classes/${classB.id}`)).status).toBe(404)
  expect((await as(bea).get(`/organizations/${org}/reports/summary?from=${today()}&to=${today()}`)).status).toBe(404)

  // 9. School-wide reports agree with the lifecycle.
  const s = (await as(ines).get(`/organizations/${org}/reports/summary?from=${today()}&to=${today()}`)).body
  expect(s.period.timeZone).toBe('Africa/Kigali')
  expect(s.learners).toMatchObject({ current: 4, former: 1 }) // amani, uwase, kid, kid2 current; bea former
  expect(s.classes).toEqual({ total: 2, active: 2, archived: 0 })
  expect(s.teachers).toBe(2)
  const learners = (await as(ines).get(`/organizations/${org}/reports/learners?from=${today()}&to=${today()}&limit=200`)).body.items as { userId: string; classification: string; classes: { name: string; leftAt: string | null }[] }[]
  const beaRow = learners.find((l) => l.userId === bea.id)!
  expect([beaRow.classification, beaRow.classes.map((c) => [c.name, c.leftAt !== null])]).toEqual(['former', [['Class B', true]]])
  const kidRow = learners.find((l) => l.userId === kid.id)!
  expect(kidRow.classes.map((c) => [c.name, c.leftAt === null])).toEqual([['Class A', false], ['Class B', true]])
  // Former learners and historical work are preserved, visible to class staff only.
  const former = (await as(tom).get(`/classes/${classB.id}/students/former`)).body.items as { user: { id: string }; reason: string }[]
  expect(former.find((f) => f.user.id === bea.id)?.reason).toBe('removed') // N3 gives the reason (was "ended" before 5.5)
  const subs = (await as(tom).get(`/classes/${classB.id}/submissions`)).body
  expect(JSON.stringify(subs)).toContain(beaProject.id)
  expect(await t.prisma.project.count({ where: { id: beaProject.id } })).toBe(1)
  const beaDetail = (await as(ines).get(`/organizations/${org}/reports/learners/${bea.id}?from=${today()}&to=${today()}`)).body
  expect([beaDetail.learner.classification, beaDetail.submissions.length]).toEqual(['former', 1])
  // Teacher scope: own classes only; participation unavailable; no teacher activity.
  const ts = (await as(tom).get(`/organizations/${org}/reports/summary?from=${today()}&to=${today()}`)).body
  expect([ts.scope, ts.participation.available]).toEqual(['teacher', false])
  expect((await as(tom).get(`/organizations/${org}/reports/teachers?from=${today()}&to=${today()}`)).status).toBe(403)

  // 10. The audit log tells the same story (Phase 5.5).
  const all = await auditOf(org)
  const acts = all.map((e) => e.action)
  for (const a of ['organization.created', 'organization.updated', 'membership.added', 'class.created', 'class.teacher_added', 'learners.imported', 'learner.created', 'enrollment.joined', 'enrollment.transferred_out', 'enrollment.transferred_in', 'class.archived', 'class.restored', 'enrollment.removed', 'membership.removed']) expect([a, acts.includes(a)]).toEqual([a, true])
  expect(acts.filter((a) => a === 'organization.updated')).toHaveLength(1)
  expect(acts.filter((a) => a === 'learner.created')).toHaveLength(2)
  expect(all.filter((e) => e.action === 'enrollment.joined' && e.subject.label === 'kid2')).toHaveLength(1) // concurrent join: one event
  expect(all.find((e) => e.action === 'membership.added')!.description).toBe('ines added tom to the organization') // P1
  expect(all.find((e) => e.action === 'class.teacher_added')!.description).toBe('ines added tom as a teacher of Class A') // P3
  expect(all.find((e) => e.action === 'membership.removed')!.description).toBe('ines removed bea from the organization') // P1 after deletion
  expect(all.find((e) => e.action === 'enrollment.removed')!.description).toBe('ines removed bea from Class B') // N3
  expect(JSON.stringify(all)).not.toMatch(/ipHash/)
  const n1 = await t.prisma.auditEvent.findMany({ where: { organizationId: org, action: 'organization.updated' } })
  expect(n1.map((r) => [r.entityId, r.relatedEntityId, r.details])).toEqual([[org, null, null]]) // N1 stores no values
  expect(JSON.stringify(n1)).not.toMatch(/Hillside STEM|Africa\/Kigali/)
  // A learner classroom sign-in in the data never surfaces.
  await t.prisma.auditEvent.create({ data: { id: 'aud_p56_signin01', actorId: kid.id, action: 'auth.class_login', entity: 'class', entityId: classA.id, organizationId: org } })
  expect((await actions(org)).includes('auth.class_login')).toBe(false)

  // 11–12. Export the log: one audit.exported event, idempotent, then visible.
  const exp = (key: string) => t.http().get(`/api/v1/organizations/${org}/audit/export`).set(ines.auth).set('Idempotency-Key', key)
  const first = await exp('p56-export-0001')
  expect(first.status).toBe(200)
  expect(first.text).toContain('ines removed bea from Class B')
  expect(first.text).not.toMatch(/auth\.class_login|audit\.exported/)
  expect((await exp('p56-export-0001')).status).toBe(200)
  const exported = (await auditOf(org)).filter((e) => e.action === 'audit.exported')
  expect(exported.map((e) => e.description)).toEqual([expect.stringMatching(/^ines exported the activity log for /)])

  // 13. Historical records remain, and nothing in the log can be changed.
  expect(await t.prisma.enrollment.findFirst({ where: { userId: bea.id, classId: classB.id } })).toMatchObject({ leftAt: expect.any(Date) })
  await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "AuditEvent" WHERE "organizationId" = $1`, org)).rejects.toThrow(/append-only/)

  // Combined boundaries: teacher ≠ admin until promoted; promotion and demotion take effect at once.
  expect((await as(tom).get(`/organizations/${org}/audit`)).status).toBe(403)
  expect((await as(tom).patch(`/organizations/${org}`, { name: 'Taken over' })).status).toBe(403)
  expect((await as(tom).post(`/organizations/${org}/members`, { login: 'tom', role: 'admin' })).status).toBe(403)
  expect((await as(ines).post(`/organizations/${org}/members`, { login: 'tom', role: 'admin' })).status).toBe(201)
  expect((await as(tom).get(`/organizations/${org}/audit`)).status).toBe(200)
  expect((await as(ines).post(`/organizations/${org}/members`, { login: 'tom', role: 'teacher' })).status).toBe(201)
  expect((await as(tom).get(`/organizations/${org}/audit`)).status).toBe(403)
  // Learners: no administrative reports, no audit.
  for (const p of [`/organizations/${org}/audit`, `/organizations/${org}/reports/summary?from=${today()}&to=${today()}`, `/organizations/${org}/audit/export`]) expect((await as(kid).get(p)).status).toBe(403)
  // Platform oversight: aggregate reports only, no audit, read-only.
  const pa = await platformAdmin(t, 'padmin')
  const agg = await as(pa).get(`/organizations/${org}/reports/summary?from=${today()}&to=${today()}`)
  expect([agg.status, agg.body.scope]).toEqual([200, 'aggregate'])
  expect(JSON.stringify(agg.body)).not.toMatch(/"(kid|bea|amani\.k)"/)
  expect((await as(pa).get(`/organizations/${org}/reports/learners?from=${today()}&to=${today()}`)).status).toBe(403)
  expect((await as(pa).get(`/organizations/${org}/audit`)).status).toBe(403)
  expect((await as(pa).patch(`/organizations/${org}`, { name: 'x' })).status).toBe(403)
  // Another organization: nothing, whatever the ids or cursors.
  const otto = await register(t, 'otto', 'teacher')
  const other = (await as(otto).post('/organizations', { name: 'Other School', type: 'school' })).body.id as string
  for (const p of [`/organizations/${org}/audit`, `/organizations/${org}/reports/summary?from=${today()}&to=${today()}`, `/classes/${classB.id}/students/former`]) expect((await as(otto).get(p)).status).toBe(404)
  const cursor = (await as(ines).get(`/organizations/${org}/audit?limit=2`)).body.nextCursor as string
  expect((await as(otto).get(`/organizations/${other}/audit?cursor=${encodeURIComponent(cursor)}`)).status).toBe(400)
  expect((await as(otto).get(`/organizations/${other}/audit?subjectId=${bea.id}`)).body.items).toEqual([])
  expect((await as(otto).get(`/organizations/${other}/reports/summary?from=${today()}&to=${today()}&classId=${classA.id}`)).status).toBe(404)
}, 300_000)
