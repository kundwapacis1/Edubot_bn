// Phase 5.5 — the organization audit viewer (plan revision 4): authorization (D5.5-1, D5.5-4), isolation, the positive
// allow-list (D5.5-5, D5.5-6), platform-staff labels (D5.5-8), filters, keyset paging, detail, the coverage fixes
// (P1, P3, N1, N3; D5.5-7), the CSV export and its `audit.exported` event (D5.5-9, D5.5-15) and the append-only trigger
// (D5.5-10). Runs only on the temporary local test database created by the test runner.
import { AuditService } from '../src/audit/audit.service'
import { register, school, student, testApp, wipe, type Account, type TestApp } from './helpers'
import { A, asUser, platformAdmin, todayUtc } from './reports-fixture'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })
afterEach(() => { jest.restoreAllMocks() })

let n = 0
const aud = () => `aud_test${String(++n).padStart(8, '0')}`

/** A world with real events from the API, plus a few inserted rows for the excluded and platform-staff cases. */
async function world() {
  const as = (who: Account) => asUser(t, who)
  const s = await school(t) // tessa: creator and admin; s.cls "tessa class"
  const tom = await register(t, 'tom', 'teacher')
  await as(s.teacher).post(`/organizations/${s.org.id}/members`, { login: 'tom', role: 'teacher' }) // membership.added (P1)
  const classB = (await as(tom).post('/classes', { organizationId: s.org.id, name: 'Class B' })).body // class.created
  await as(s.teacher).post(`/classes/${s.cls.id}/teachers`, { userId: tom.id }) // class.teacher_added (P3)
  const kid = await student(t, 'kid', s.cls.joinCode) // enrollment.joined
  const mover = await student(t, 'mover', s.cls.joinCode)
  expect((await as(s.teacher).post(`/classes/${s.cls.id}/students/${mover.id}/transfer`, { toClassId: classB.id })).status).toBeLessThan(300) // transferred_out + _in
  const lea = await student(t, 'lea', s.cls.joinCode)
  expect((await as(s.teacher).del(`/organizations/${s.org.id}/members/${lea.id}`)).status).toBe(204) // N3: enrollment.removed + membership.removed
  const leo = await student(t, 'leo', classB.joinCode)
  expect((await as(leo).del(`/organizations/${s.org.id}/members/${leo.id}`)).status).toBe(204) // N3: enrollment.left (self)
  expect((await as(s.teacher).patch(`/organizations/${s.org.id}`, { name: 'Tessa Academy' })).status).toBe(200) // N1
  expect((await as(s.teacher).patch(`/organizations/${s.org.id}`, { name: 'Tessa Academy' })).status).toBe(200) // no change: no event
  await as(s.teacher).post(`/classes/${s.cls.id}/join-code`) // class.code_rotated
  const other = await school(t, 'otto')
  const pa = await platformAdmin(t, 'padmin')
  const author = await register(t, 'ada', 'teacher')
  await t.prisma.user.update({ where: { id: author.id }, data: { role: 'content_author' } })
  const manager = await register(t, 'mia', 'teacher')
  await t.prisma.platformManagerAssignment.create({ data: { id: 'pma_test0001', userId: manager.id, assignedById: pa.id, revokedAt: new Date() } })
  const at = new Date()
  // Excluded actions in this organization (D5.5-5, D5.5-6) and an account-level event (no organization).
  await t.prisma.auditEvent.createMany({ data: [
    { id: aud(), actorId: kid.id, action: 'auth.class_login', entity: 'class', entityId: s.cls.id, organizationId: s.org.id, ipHash: 'f'.repeat(32), at },
    { id: aud(), actorId: kid.id, action: 'auth.class_login_failed', entity: 'class', entityId: s.cls.id, organizationId: s.org.id, at },
    { id: aud(), actorId: kid.id, action: 'project.deleted', entity: 'project', entityId: 'proj_x', organizationId: s.org.id, at },
    { id: aud(), actorId: kid.id, action: 'project.visibility', entity: 'project', entityId: 'proj_x', organizationId: s.org.id, at },
    { id: aud(), actorId: kid.id, action: 'auth.login', entity: 'user', entityId: kid.id, organizationId: null, at },
  ] })
  // Platform-staff actors on allowed actions: a platform_admin, a non-member content_author, a former Platform Manager.
  const staffEvents = { pa: aud(), author: aud(), manager: aud() }
  await t.prisma.auditEvent.createMany({ data: [
    { id: staffEvents.pa, actorId: pa.id, action: 'class.archived', entity: 'class', entityId: classB.id, relatedEntityId: s.org.id, organizationId: s.org.id, at },
    { id: staffEvents.author, actorId: author.id, action: 'resource.created', entity: 'curriculum_resource', entityId: 'res_none', organizationId: s.org.id, at },
    { id: staffEvents.manager, actorId: manager.id, action: 'resource.approved', entity: 'curriculum_resource', entityId: 'res_none', organizationId: s.org.id, at },
  ] })
  return { s, tom, classB, kid, mover, lea, leo, other, pa, author, manager, staffEvents }
}

const list = (who: Account, org: string, q: Record<string, string> = {}) => asUser(t, who).get(`/organizations/${org}/audit?${new URLSearchParams(q)}`)
const exportCsv = (who: Account | null, org: string, key: string | null, q: Record<string, string> = {}) => {
  const r = t.http().get(`${A}/organizations/${org}/audit/export?${new URLSearchParams(q)}`)
  if (who) r.set(who.auth)
  if (key) r.set('Idempotency-Key', key)
  return r.buffer(true).parse((res, cb) => { let d = ''; res.setEncoding('utf8'); res.on('data', (c: string) => { d += c }); res.on('end', () => cb(null, d)) })
}
const exportEvents = (org: string) => t.prisma.auditEvent.findMany({ where: { organizationId: org, action: 'audit.exported' } })
type Item = { id: string; at: string; action: string; category: string; description: string; writeMode: string; actor: { kind: string; userId: string | null; displayName: string | null }; subject: { type: string; label: string | null }; related: { type: string; label: string | null } | null }

describe('Phase 5.5 authorization (D5.5-1, D5.5-4; the Phase 5.5 tests D5.5-12 asks for)', () => {
  test('admins only: teacher, learner and platform oversight 403; former members, other organizations and unknown 404; 401', async () => {
    const w = await world()
    const eventId = (await list(w.s.teacher, w.s.org.id)).body.items[0].id as string
    const routes = (org: string) => [`/organizations/${org}/audit`, `/organizations/${org}/audit/${eventId}`]
    for (const p of routes(w.s.org.id)) {
      expect((await asUser(t, w.s.teacher).get(p)).status).toBe(200)
      for (const [who, code] of [[w.tom, 403], [w.kid, 403], [w.pa, 403], [w.lea, 404], [w.other.teacher, 404]] as const) expect([p, (await asUser(t, who).get(p)).status]).toEqual([p, code])
      expect((await t.http().get(`${A}${p}`)).status).toBe(401)
    }
    expect((await asUser(t, w.s.teacher).get('/organizations/org_doesnotexist/audit')).status).toBe(404)
    for (const [who, code] of [[w.tom, 403], [w.kid, 403], [w.pa, 403], [w.other.teacher, 404]] as const) expect((await exportCsv(who, w.s.org.id, 'k-denied')).status).toBe(code)
    expect((await exportCsv(null, w.s.org.id, 'k-anon')).status).toBe(401)
    expect(await exportEvents(w.s.org.id)).toEqual([]) // refused exports record nothing
  })

  test('read-only routes: POST, PATCH and DELETE give 404', async () => {
    const w = await world()
    const id = (await list(w.s.teacher, w.s.org.id)).body.items[0].id
    for (const p of [`/organizations/${w.s.org.id}/audit`, `/organizations/${w.s.org.id}/audit/${id}`, `/organizations/${w.s.org.id}/audit/export`]) {
      expect((await asUser(t, w.s.teacher).post(p)).status).toBe(404)
      expect((await asUser(t, w.s.teacher).patch(p, {})).status).toBe(404)
      expect((await asUser(t, w.s.teacher).del(p)).status).toBe(404)
    }
  })
})

describe('the list (WP-1)', () => {
  test('allowed events only, newest first, with descriptions; excluded sign-in, project and account-level events never appear', async () => {
    const w = await world()
    const r = await list(w.s.teacher, w.s.org.id, { limit: '200' })
    expect(r.status).toBe(200)
    const items = r.body.items as Item[]
    const actions = items.map((i) => i.action)
    for (const excluded of ['auth.class_login', 'auth.class_login_failed', 'project.deleted', 'project.visibility', 'auth.login']) expect(actions).not.toContain(excluded)
    for (const shown of ['organization.created', 'organization.updated', 'membership.added', 'membership.removed', 'class.created', 'class.teacher_added', 'enrollment.joined', 'enrollment.transferred_out', 'enrollment.transferred_in', 'enrollment.removed', 'enrollment.left', 'class.code_rotated']) expect(actions).toContain(shown)
    expect(actions.filter((a) => a === 'organization.updated')).toHaveLength(1) // the no-op PATCH recorded nothing
    const keys = items.map((i) => `${i.at}|${i.id}`)
    expect(keys).toEqual([...keys].sort().reverse()) // at desc, then id desc
    expect(r.body.period).toEqual({ from: expect.any(String), to: expect.any(String), timeZone: 'UTC' })
    expect(r.body.limitations.length).toBeGreaterThan(3)
    const text = (a: string) => items.find((i) => i.action === a)!.description
    expect(items.filter((i) => i.action === 'enrollment.joined').map((i) => i.description)).toEqual(expect.arrayContaining(['kid joined tessa class', 'leo joined Class B']))
    expect(text('class.teacher_added')).toBe('tessa added tom as a teacher of tessa class')
    expect(text('organization.updated')).toBe('tessa changed the organization settings')
    expect(items.filter((i) => i.action === 'enrollment.removed').map((i) => i.description)).toEqual(['tessa removed lea from tessa class'])
    expect(items.find((i) => i.action === 'enrollment.left')!.description).toBe('leo left Class B')
    // Never any ipHash or secret in the JSON (one excluded row carries an ipHash; an allowed one is given one below).
    await t.prisma.auditEvent.create({ data: { id: aud(), actorId: w.s.teacher.id, action: 'class.created', entity: 'class', entityId: w.s.cls.id, organizationId: w.s.org.id, ipHash: 'e'.repeat(32) } })
    const raw = JSON.stringify((await list(w.s.teacher, w.s.org.id, { limit: '200' })).body)
    for (const secret of ['ipHash', 'e'.repeat(32), 'f'.repeat(32), w.s.cls.joinCode, w.s.teacher.token]) expect(raw).not.toContain(secret)
  })

  test('platform staff (D5.5-8): platform_admin, non-member content_author and former Platform Manager appear only as "Platform administrator"', async () => {
    const w = await world()
    const body = (await list(w.s.teacher, w.s.org.id, { limit: '200' })).body
    const byId = new Map((body.items as Item[]).map((i) => [i.id, i]))
    for (const id of Object.values(w.staffEvents)) {
      expect(byId.get(id)!.actor).toEqual({ kind: 'platform_administrator', userId: null, displayName: null, username: null })
      expect(byId.get(id)!.description.startsWith('Platform administrator ')).toBe(true)
    }
    const raw = JSON.stringify(body)
    for (const banned of [w.pa.id, w.author.id, w.manager.id, '"padmin"', '"ada"', '"mia"']) expect(raw).not.toContain(banned)
    for (const who of [w.pa, w.author, w.manager]) expect((await list(w.s.teacher, w.s.org.id, { actorId: who.id })).body.items).toEqual([]) // cannot be singled out
  })

  test('filters: category, action, actor, subject; excluded or unknown actions, unknown fields and bad periods give 400', async () => {
    const w = await world()
    const acts = async (q: Record<string, string>) => ((await list(w.s.teacher, w.s.org.id, { limit: '200', ...q })).body.items as Item[]).map((i) => i.action)
    expect(new Set(await acts({ category: 'members' }))).toEqual(new Set(['membership.added', 'membership.removed']))
    expect(await acts({ action: 'class.code_rotated' })).toEqual(['class.code_rotated'])
    expect(await acts({ category: 'members', action: 'class.code_rotated' })).toEqual([]) // contradictory: nothing
    expect((await acts({ actorId: w.kid.id })).sort()).toEqual(['enrollment.joined'])
    // Subject: the learner as primary subject; a class as primary or related subject.
    expect((await acts({ subjectId: w.mover.id })).sort()).toEqual(['enrollment.joined', 'enrollment.transferred_in', 'enrollment.transferred_out'])
    expect(await acts({ subjectId: w.classB.id })).toEqual(expect.arrayContaining(['class.created', 'enrollment.transferred_in', 'enrollment.joined', 'enrollment.left']))
    for (const bad of <Record<string, string>[]>[{ action: 'auth.class_login' }, { action: 'project.deleted' }, { action: 'auth.login' }, { category: 'sign_in' }, { evil: '1' }, { from: '2026-05-01', to: '2026-04-01' }, { from: '2025-01-01', to: '2026-01-02' }, { from: '2026-02-30', to: '2026-03-01' }, { from: todayUtc() }]) {
      expect([bad, (await list(w.s.teacher, w.s.org.id, bad)).status]).toEqual([bad, 400])
    }
    // Another organization's ids reveal nothing.
    expect(await acts({ subjectId: w.other.cls.id })).toEqual([])
    expect(await acts({ actorId: w.other.teacher.id })).toEqual([])
  })

  test('keyset paging: every event exactly once in order; forged, foreign and other-filter cursors 400', async () => {
    const w = await world()
    const all = ((await list(w.s.teacher, w.s.org.id, { limit: '200' })).body.items as Item[]).map((i) => i.id)
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const r = await list(w.s.teacher, w.s.org.id, { limit: '3', ...(cursor ? { cursor } : {}) })
      seen.push(...(r.body.items as Item[]).map((i) => i.id))
      cursor = r.body.nextCursor ?? undefined
      pages++
    } while (cursor && pages < 50)
    expect(seen).toEqual(all)
    expect(new Set(seen).size).toBe(seen.length)
    const first = (await list(w.s.teacher, w.s.org.id, { limit: '3' })).body.nextCursor as string
    expect((await list(w.s.teacher, w.s.org.id, { cursor: first, category: 'members' })).status).toBe(400) // other filters
    expect((await list(w.s.teacher, w.s.org.id, { cursor: `${first.slice(0, -2)}xx` })).status).toBe(400) // tampered
    expect((await list(w.s.teacher, w.s.org.id, { cursor: 'forged.cursor' })).status).toBe(400)
    await asUser(t, w.s.teacher).post(`/organizations/${w.s.org.id}/members`, { login: 'otto', role: 'admin' })
    expect((await list(w.other.teacher, w.s.org.id, { cursor: first })).status).toBe(400) // another caller's cursor
  })
})

describe('the detail (WP-2)', () => {
  test('transfer pair, "does not record" notes, and the same 404 for unknown, foreign and excluded events', async () => {
    const w = await world()
    const items = (await list(w.s.teacher, w.s.org.id, { limit: '200' })).body.items as Item[]
    const out = items.find((i) => i.action === 'enrollment.transferred_out')!
    const d = (await asUser(t, w.s.teacher).get(`/organizations/${w.s.org.id}/audit/${out.id}`)).body
    expect([d.description, d.pair?.action, d.pair?.description]).toEqual(['tessa moved mover out of tessa class', 'enrollment.transferred_in', 'tessa moved mover into Class B'])
    expect(d.writeMode).toBe('transactional')
    const role = items.find((i) => i.action === 'membership.added')!
    const rd = (await asUser(t, w.s.teacher).get(`/organizations/${w.s.org.id}/audit/${role.id}`)).body
    expect(rd.notRecorded).toEqual(expect.arrayContaining([expect.stringMatching(/may be missing/)]))
    const setting = items.find((i) => i.action === 'organization.updated')!
    expect((await asUser(t, w.s.teacher).get(`/organizations/${w.s.org.id}/audit/${setting.id}`)).body.notRecorded).toEqual(expect.arrayContaining(['Which settings changed, and their values, are not recorded.']))
    const excluded = (await t.prisma.auditEvent.findFirst({ where: { organizationId: w.s.org.id, action: 'auth.class_login' } }))!.id
    const foreign = (await t.prisma.auditEvent.findFirst({ where: { organizationId: w.other.org.id } }))!.id
    const answers = await Promise.all([excluded, foreign, 'aud_doesnotexist'].map(async (id) => (await asUser(t, w.s.teacher).get(`/organizations/${w.s.org.id}/audit/${id}`)).body.error?.code))
    expect(answers).toEqual(['not_found', 'not_found', 'not_found'])
  })
})

describe('coverage fixes (WP-4, D5.5-7) as stored rows', () => {
  test('P1 and P3 name the person; N1 stores no value; N3 writes one transactional event per ended enrollment', async () => {
    const w = await world()
    const rows = await t.prisma.auditEvent.findMany({ where: { organizationId: w.s.org.id } })
    const one = (action: string, extra: object = {}) => rows.filter((r) => r.action === action && Object.entries(extra).every(([k, v]) => (r as Record<string, unknown>)[k] === v))
    expect(one('membership.added', { relatedEntityId: w.tom.id })).toHaveLength(1) // P1
    expect(one('membership.removed', { relatedEntityId: w.lea.id, actorId: w.s.teacher.id })).toHaveLength(1)
    expect(one('membership.removed', { relatedEntityId: w.leo.id, actorId: w.leo.id })).toHaveLength(1)
    expect(one('class.teacher_added', { relatedEntityId: w.tom.id })).toHaveLength(1) // P3
    const n1 = one('organization.updated')
    expect(n1.map((r) => [r.entity, r.entityId, r.relatedEntityId, r.details])).toEqual([['organization', w.s.org.id, null, null]])
    expect(JSON.stringify(n1)).not.toContain('Tessa Academy') // N1: no value
    expect(one('enrollment.removed', { entityId: w.lea.id, relatedEntityId: w.s.cls.id, actorId: w.s.teacher.id })).toHaveLength(1) // N3
    expect(one('enrollment.left', { entityId: w.leo.id, relatedEntityId: w.classB.id, actorId: w.leo.id })).toHaveLength(1)
    expect(rows.filter((r) => r.action !== 'audit.exported').every((r) => r.details === null)).toBe(true) // only audit.exported writes details
  })

  test('N3 is transactional: when its event cannot be written, the member removal is rolled back', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const audit = t.app.get(AuditService)
    jest.spyOn(audit, 'recordLifecycle').mockRejectedValueOnce(new Error('audit store unavailable'))
    expect((await asUser(t, s.teacher).del(`/organizations/${s.org.id}/members/${kid.id}`)).status).toBe(500)
    expect(await t.prisma.membership.count({ where: { organizationId: s.org.id, userId: kid.id } })).toBe(1)
    expect(await t.prisma.enrollment.count({ where: { userId: kid.id, leftAt: null } })).toBe(1)
  })
})

describe('CSV export and audit.exported (WP-8, D5.5-9, D5.5-15)', () => {
  const lines = (csv: string) => csv.replace(/^﻿/, '').split('\r\n')
  const rowsOf = (csv: string) => { const l = lines(csv); const h = l.findIndex((x) => x.startsWith('Event id,')); return l.slice(h + 1, l.indexOf('', h + 1)) }

  test('admin export: the JSON rows, fixed safe columns, file name, one audit.exported event with the §3.6 details', async () => {
    const w = await world()
    const q = { category: 'enrollment', subjectId: w.mover.id }
    const r = await exportCsv(w.s.teacher, w.s.org.id, 'key-1', q)
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/^text\/csv/)
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="edubot-activity-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv"$/)
    const csv = r.body as string
    expect(csv.startsWith('﻿')).toBe(true)
    expect(lines(csv)).toEqual(expect.arrayContaining(['Report,Organization activity', 'Organization,Tessa Academy', 'Filters,category: Enrollment; subject filter applied']))
    const header = lines(csv).find((x) => x.startsWith('Event id,'))
    expect(header).toBe('Event id,Time (UTC),Time (UTC),Category,Action,Description,Actor,Subject type,Subject,Related type,Related subject,Recorded,Notes')
    const json = ((await list(w.s.teacher, w.s.org.id, { ...q, limit: '200' })).body.items as Item[]).map((i) => i.id)
    expect(rowsOf(csv).map((x) => x.split(',')[0])).toEqual(json)
    for (const id of [w.mover.id, w.s.cls.id, w.classB.id, w.s.teacher.id, 'ipHash', w.s.cls.joinCode]) expect(csv).not.toContain(id) // no internal ids or secrets
    const ev = await exportEvents(w.s.org.id)
    expect(ev.map((e) => ({ actorId: e.actorId, entity: e.entity, entityId: e.entityId, relatedEntityId: e.relatedEntityId, ipHash: e.ipHash, details: e.details }))).toEqual([{
      actorId: w.s.teacher.id, entity: 'organization', entityId: w.s.org.id, relatedEntityId: null, ipHash: null,
      details: { v: 1, from: expect.any(String), to: todayUtc(), timeZone: 'UTC', filters: { category: 'enrollment', action: null, actor: false, subject: true } },
    }])
    expect(JSON.stringify(ev)).not.toContain(w.mover.id) // the filtered person is not recorded
    // The event is visible to the admin, as "Audit log exported", and in the audit category.
    const shown = ((await list(w.s.teacher, w.s.org.id, { category: 'audit' })).body.items as Item[])
    expect(shown.map((i) => [i.action, i.description])).toEqual([['audit.exported', expect.stringMatching(/^tessa exported the activity log for \d{4}-\d{2}-\d{2} – \d{4}-\d{2}-\d{2} \(filters: Enrollment; a subject\)$/)]])
    expect(((await list(w.other.teacher, w.other.org.id, { limit: '200' })).body.items as Item[]).some((i) => i.action === 'audit.exported')).toBe(false)
  })

  test('platform staff and excluded events in the file; formula injection neutralized; the file never holds its own event', async () => {
    const w = await world()
    await t.prisma.classRoom.update({ where: { id: w.classB.id }, data: { name: '=HYPERLINK("http://evil","x")' } })
    const csv = (await exportCsv(w.s.teacher, w.s.org.id, 'key-f')).body as string
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"",""x"")`) // apostrophe-prefixed and quoted
    for (const banned of [w.pa.id, w.author.id, w.manager.id, ',padmin,', ',ada,', ',mia,', 'auth.class_login', 'project.deleted', 'project.visibility', 'auth.login']) expect(csv).not.toContain(banned)
    expect(csv).toContain('Platform administrator')
    expect(csv).not.toContain('audit.exported') // its own event is recorded after the build
  })

  test('retries: the same key and filters replay the same range with no second event (also simultaneously); a reused key with other filters 409', async () => {
    const w = await world()
    const first = (await exportCsv(w.s.teacher, w.s.org.id, 'key-r')).body as string
    await asUser(t, w.s.teacher).post(`/classes/${w.s.cls.id}/join-code`) // a new event after the snapshot
    const again = await exportCsv(w.s.teacher, w.s.org.id, 'key-r')
    expect(again.status).toBe(200)
    expect(rowsOf(again.body as string)).toEqual(rowsOf(first)) // same snapshot: no newer event, not its own event
    expect(await exportEvents(w.s.org.id)).toHaveLength(1)
    const both = await Promise.all([exportCsv(w.s.teacher, w.s.org.id, 'key-sim'), exportCsv(w.s.teacher, w.s.org.id, 'key-sim')])
    expect(both.map((x) => x.status)).toEqual([200, 200])
    expect(await exportEvents(w.s.org.id)).toHaveLength(2) // one per key
    const reused = await exportCsv(w.s.teacher, w.s.org.id, 'key-r', { category: 'members' })
    expect([reused.status, JSON.parse(reused.body as string).error.code]).toEqual([409, 'idempotency_key_reused'])
    expect(await exportEvents(w.s.org.id)).toHaveLength(2)
    // A new key is a new export operation.
    await exportCsv(w.s.teacher, w.s.org.id, 'key-new')
    expect(await exportEvents(w.s.org.id)).toHaveLength(3)
  })

  test('failures record nothing: missing key, bad filters, too large (422), and a failed event write (no file: export_not_recorded)', async () => {
    const w = await world()
    for (const [key, q, code] of [[null, {}, 400], ['bad key with spaces', {}, 400], ['k1', { action: 'auth.class_login' }, 400], ['k2', { evil: '1' }, 400]] as const) {
      expect((await exportCsv(w.s.teacher, w.s.org.id, key, q as Record<string, string>)).status).toBe(code)
    }
    const audit = t.app.get(AuditService)
    jest.spyOn(audit, 'recordExport').mockRejectedValueOnce(new Error('audit store unavailable'))
    const failed = await exportCsv(w.s.teacher, w.s.org.id, 'k-fail')
    expect(failed.status).toBe(500)
    expect(failed.headers['content-type']).toMatch(/json/)
    expect(JSON.parse(failed.body as string).error.code).toBe('export_not_recorded')
    expect(await t.prisma.idempotencyKey.count({ where: { key: 'k-fail' } })).toBe(0)
    expect(await exportEvents(w.s.org.id)).toEqual([])
    // 50,001 allowed events: 422 before any byte, nothing recorded.
    const at = new Date()
    for (let i = 0; i < 50_001; i += 10_000) {
      await t.prisma.auditEvent.createMany({ data: Array.from({ length: Math.min(10_000, 50_001 - i) }, (_, j) => ({ id: `aud_bulk${String(i + j).padStart(8, '0')}`, actorId: w.s.teacher.id, action: 'class.code_rotated', entity: 'class', entityId: w.s.cls.id, relatedEntityId: w.s.org.id, organizationId: w.s.org.id, at })) })
    }
    const big = await exportCsv(w.s.teacher, w.s.org.id, 'k-big')
    expect([big.status, JSON.parse(big.body as string).error.code]).toEqual([422, 'export_too_large'])
    expect(await exportEvents(w.s.org.id)).toEqual([])
  }, 300_000)
})

describe('append-only trigger (WP-3, D5.5-10)', () => {
  test('ordinary UPDATE and DELETE are rejected and the row is unchanged; INSERT works', async () => {
    const s = await school(t)
    const row = (await t.prisma.auditEvent.findFirst({ where: { organizationId: s.org.id } }))!
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "AuditEvent" SET action = 'x' WHERE id = $1`, row.id)).rejects.toThrow(/append-only/)
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "AuditEvent" WHERE id = $1`, row.id)).rejects.toThrow(/append-only/)
    expect(await t.prisma.auditEvent.findUnique({ where: { id: row.id } })).toEqual(row)
    await t.prisma.auditEvent.create({ data: { id: aud(), action: 'class.created', entity: 'class', organizationId: s.org.id } })
  })
})
