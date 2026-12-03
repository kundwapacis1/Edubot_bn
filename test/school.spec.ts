// Phase 3.5 — school workflows: bulk learner import (preview → confirm, safe retries, one-time PINs never stored or
// replayed), all-or-nothing learner creation, least-privilege member lists, co-teacher removal, and isolation between
// classes and organizations.
import { PASSWORD, register, school, student, testApp, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'
const preview = (who: Account, classId: string, csv: string) => t.http().post(`${A}/classes/${classId}/students/import/preview`).set(who.auth).send({ csv })
const importCsv = (who: Account, classId: string, csv: string, importKey: string, includeDuplicates = false) =>
  t.http().post(`${A}/classes/${classId}/students/import`).set(who.auth).send({ csv, importKey, includeDuplicates })

/** A second teacher (not an admin) in the same organization, teaching a class of their own. */
async function colleague(s: Awaited<ReturnType<typeof school>>, username = 'tomas') {
  const teacher = await register(t, username, 'teacher')
  expect((await t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login: username, role: 'teacher' })).status).toBe(201)
  const cls = (await t.http().post(`${A}/classes`).set(teacher.auth).send({ organizationId: s.org.id, name: `${username} class` })).body
  return { teacher, cls }
}

describe('bulk learner import', () => {
  test('preview judges every row and creates nothing: ready, duplicates (file and class), invalid, unavailable usernames', async () => {
    const s = await school(t)
    await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Keza M' }] })
    await register(t, 'taken.name')
    const csv = '﻿Name,Username\r\nAmani K,amani.k\r\n"Uwase, Grace",\r\nkeza m,\r\n,nobody\r\nAmani K,\r\nIneza,Bad Name!\r\nGatete,taken.name\r\nMugisha,amani.k\r\n\r\n'
    const before = await t.prisma.user.count()
    const r = await preview(s.teacher, s.cls.id, csv)
    expect(r.status).toBe(200)
    const byLine = Object.fromEntries(r.body.rows.map((x: any) => [x.line, x]))
    expect(byLine[2]).toMatchObject({ displayName: 'Amani K', username: 'amani.k', status: 'ready', issues: [] })
    expect(byLine[3]).toMatchObject({ displayName: 'Uwase, Grace', username: null, status: 'ready' })
    expect(byLine[4]).toMatchObject({ status: 'duplicate', issues: [expect.objectContaining({ code: 'already_in_class' })] })
    expect(byLine[5].issues.map((i: any) => i.code)).toContain('name_missing')
    expect(byLine[6].issues.map((i: any) => i.code)).toEqual(['duplicate_in_file'])
    expect(byLine[7].issues.map((i: any) => i.code)).toEqual(['username_invalid'])
    expect(byLine[8].issues.map((i: any) => i.code)).toEqual(['username_unavailable'])
    expect(byLine[9].issues.map((i: any) => i.code)).toEqual(['username_duplicate_in_file'])
    expect(r.body.counts).toEqual({ total: 8, ready: 2, duplicate: 1, invalid: 5 })
    expect(await t.prisma.user.count()).toBe(before)
  })

  test('empty, malformed, oversized and wrongly shaped files are refused with a reason', async () => {
    const s = await school(t)
    const codeOf = async (csv: string) => (await preview(s.teacher, s.cls.id, csv)).body.error?.code
    expect(await codeOf('')).toBe('csv_empty')
    expect(await codeOf('name\n')).toBe('csv_no_rows')
    expect(await codeOf('first,last\nKeza,M\n')).toBe('csv_no_name_column')
    expect(await codeOf('name\n"Keza\n')).toBe('csv_unclosed_quote')
    expect(await codeOf(`name\n${Array.from({ length: 201 }, (_, i) => `Learner ${i}`).join('\n')}\n`)).toBe('csv_too_many_rows')
    expect(await codeOf(`name\n${'é'.repeat(40_000)}\n`)).toBe('csv_too_large') // under the character limit, over 64 KB
    expect((await preview(s.teacher, s.cls.id, 'x'.repeat(70_000))).status).toBe(400) // over the request field limit
    expect((await t.http().post(`${A}/classes/${s.cls.id}/students/import/preview`).set(s.teacher.auth).send({ csv: 42 })).status).toBe(400)
  })

  test('confirm creates the ready rows in one go with new one-time PINs that work; skips duplicates; reports failures', async () => {
    const s = await school(t)
    await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Keza M' }] })
    await t.http().patch(`${A}/classes/${s.cls.id}`).set(s.teacher.auth).send({ classroomSignInEnabled: true })
    const csv = 'name,username\nAmani K,amani.k\nUwase Grace,\nKeza M,\nBad,!!\n'
    const r = await importCsv(s.teacher, s.cls.id, csv, 'import-key-0001')
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ alreadyProcessed: false, counts: { total: 4, created: 2, skipped: 1, failed: 1 } })
    expect(r.body.created.map((c: any) => [c.line, c.displayName, c.username])).toEqual([[2, 'Amani K', 'amani.k'], [3, 'Uwase Grace', expect.stringMatching(/^uwasegrace\.[0-9a-f]{4}$/)]])
    expect(r.body.created.every((c: any) => /^\d{6}$/.test(c.oneTimeCredential))).toBe(true)
    expect(r.body.skipped.map((x: any) => x.displayName)).toEqual(['Keza M'])
    expect(r.body.failed.map((x: any) => [x.line, x.issues[0].code])).toEqual([[5, 'username_invalid']])

    // Enrolled in this class, members of the organization, managed by it; the PIN signs in with the class code.
    const amani = r.body.created[0]
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: amani.userId, leftAt: null } })).toBe(1)
    expect((await t.prisma.user.findUniqueOrThrow({ where: { id: amani.userId } })).managedByOrganizationId).toBe(s.org.id)
    const login = await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: amani.userId, pin: amani.oneTimeCredential })
    expect(login.status).toBe(200)
    expect((await t.http().get(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth)).body.items.length).toBe(3)
  })

  test('includeDuplicates also creates the rows whose name is already in the class (the teacher confirmed)', async () => {
    const s = await school(t)
    await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Keza M' }] })
    const r = await importCsv(s.teacher, s.cls.id, 'name\nKeza M\n', 'import-key-dups', true)
    expect(r.body.counts).toMatchObject({ created: 1, skipped: 0 })
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, leftAt: null } })).toBe(2)
  })

  test('a retry with the same key never creates the learners twice and never repeats a PIN; another file under that key is refused', async () => {
    const s = await school(t)
    const csv = 'name\nAmani K\nUwase Grace\n'
    const first = await importCsv(s.teacher, s.cls.id, csv, 'retry-key-0001')
    const pins = first.body.created.map((c: any) => c.oneTimeCredential)
    const again = await importCsv(s.teacher, s.cls.id, csv, 'retry-key-0001')
    expect(again.status).toBe(201)
    expect(again.body).toMatchObject({ alreadyProcessed: true, counts: first.body.counts })
    expect(again.body.created.map((c: any) => c.userId)).toEqual(first.body.created.map((c: any) => c.userId))
    expect(again.body.created.every((c: any) => c.oneTimeCredential === null)).toBe(true)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id } })).toBe(2)
    expect((await importCsv(s.teacher, s.cls.id, 'name\nSomeone else\n', 'retry-key-0001')).body.error.code).toBe('idempotency_mismatch')

    // Two concurrent sends of one import (a double click, a resent request): still one set of learners.
    const both = await Promise.all([importCsv(s.teacher, s.cls.id, 'name\nIneza\n', 'race-key-00001'), importCsv(s.teacher, s.cls.id, 'name\nIneza\n', 'race-key-00001')])
    expect(both.map((x) => x.status)).toEqual([201, 201])
    expect(await t.prisma.user.count({ where: { displayName: 'Ineza' } })).toBe(1)

    // Secrecy: the stored retry record and the audit log hold no PIN; only the first answer had them.
    const stored = JSON.stringify(await t.prisma.idempotencyKey.findMany())
    const audit = JSON.stringify(await t.prisma.auditEvent.findMany())
    for (const pin of pins) { expect(stored).not.toContain(pin); expect(audit).not.toContain(pin) }
    expect(stored).not.toContain('oneTimeCredential')
    expect((await t.prisma.credential.findMany()).every((c) => !pins.includes(c.hash))).toBe(true) // only Argon2 hashes
  })

  test('only the class teacher (or an org admin) may preview or import: learners 403, other teachers and outsiders 404', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const other = await school(t, 'otto')
    const c = await colleague(s)
    // A colleague in the same organization who does not teach this class has no relation to it: 404, like an outsider.
    for (const [who, status] of [[kid, 403], [other.teacher, 404], [c.teacher, 404]] as const) {
      const p = await preview(who, s.cls.id, 'name\nX\n')
      const i = await importCsv(who, s.cls.id, 'name\nX\n', `auth-key-${who.id.slice(-8)}`)
      expect([p.status, i.status]).toEqual([status, status])
    }
    expect(await t.prisma.user.count({ where: { displayName: 'X' } })).toBe(0)
  })
})

describe('creating learners is all or nothing', () => {
  test('a taken username on a later row creates nobody (earlier rows used to be created without their PINs being shown)', async () => {
    const s = await school(t)
    await register(t, 'taken.name')
    const r = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Amani' }, { displayName: 'Uwase', username: 'taken.name' }] })
    expect(r.status).toBe(409)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id } })).toBe(0)
    const twice = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Amani', username: 'same.name' }, { displayName: 'Uwase', username: 'same.name' }] })
    expect(twice.status).toBe(409)
    expect(await t.prisma.user.count({ where: { username: 'same.name' } })).toBe(0)
    const ok = await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Amani' }, { displayName: 'Uwase' }] })
    expect(ok.body.created.length).toBe(2)
    expect(await t.prisma.credential.count({ where: { userId: { in: ok.body.created.map((c: any) => c.user.id) } } })).toBe(2)
  })
})

describe('teachers with several classes', () => {
  test('imports, rosters and progress stay in the class they were made for', async () => {
    const s = await school(t)
    const second = (await t.http().post(`${A}/classes`).set(s.teacher.auth).send({ organizationId: s.org.id, name: 'Second class' })).body
    await importCsv(s.teacher, s.cls.id, 'name\nOnly In First\n', 'multi-key-0001')
    await importCsv(s.teacher, second.id, 'name\nOnly In Second\n', 'multi-key-0002')
    const names = async (cls: string) => (await t.http().get(`${A}/classes/${cls}/students`).set(s.teacher.auth)).body.items.map((u: any) => u.displayName)
    expect(await names(s.cls.id)).toEqual(['Only In First'])
    expect(await names(second.id)).toEqual(['Only In Second'])
    const progress = async (cls: string) => (await t.http().get(`${A}/classes/${cls}/progress`).set(s.teacher.auth)).body.items.map((r: any) => r.displayName)
    expect(await progress(second.id)).toEqual(['Only In Second'])
    expect((await t.http().get(`${A}/classes`).set(s.teacher.auth)).body.map((c: any) => c.id).sort()).toEqual([s.cls.id, second.id].sort())
    // The same import key in another class is a different import: refused, not replayed into the wrong class.
    expect((await importCsv(s.teacher, second.id, 'name\nOnly In First\n', 'multi-key-0001')).body.error.code).toBe('idempotency_mismatch')
  })
})

describe('organization management (least privilege)', () => {
  test('a teacher sees staff and the learners of classes they teach — not other teachers\' learners; admins see everyone', async () => {
    const s = await school(t)
    const c = await colleague(s)
    const mine = await student(t, 'mine', c.cls.joinCode)
    const theirs = await student(t, 'theirs', s.cls.joinCode)
    const list = async (who: Account) => (await t.http().get(`${A}/organizations/${s.org.id}/members`).set(who.auth)).body.items.map((m: any) => m.user.id).sort()
    expect(await list(c.teacher)).toEqual([s.teacher.id, c.teacher.id, mine.id].sort())
    expect(await list(s.teacher)).toEqual([s.teacher.id, c.teacher.id, mine.id, theirs.id].sort())
    expect((await t.http().get(`${A}/organizations/${s.org.id}/members`).set(mine.auth)).status).toBe(403)
    // Teaching a class gives no organization-wide powers.
    expect((await t.http().post(`${A}/organizations/${s.org.id}/members`).set(c.teacher.auth).send({ login: 'mine', role: 'admin' })).status).toBe(403)
    expect((await t.http().patch(`${A}/organizations/${s.org.id}`).set(c.teacher.auth).send({ name: 'Mine now' })).status).toBe(403)
  })

  test('co-teachers: added from the same organization, removed by a class teacher; the last teacher stays; outsiders 404', async () => {
    const s = await school(t)
    const c = await colleague(s)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const other = await school(t, 'otto')
    expect((await t.http().post(`${A}/classes/${s.cls.id}/teachers`).set(s.teacher.auth).send({ userId: c.teacher.id })).status).toBe(204)
    expect((await t.http().get(`${A}/classes/${s.cls.id}/students`).set(c.teacher.auth)).status).toBe(200)
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/teachers/${c.teacher.id}`).set(kid.auth)).status).toBe(403)
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/teachers/${c.teacher.id}`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/teachers/${c.teacher.id}`).set(s.teacher.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/classes/${s.cls.id}/students`).set(c.teacher.auth)).status).toBe(404) // no longer its teacher: no relation
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/teachers/${s.teacher.id}`).set(s.teacher.auth)).body.error.code).toBe('last_teacher')
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/teachers/${kid.id}`).set(s.teacher.auth)).status).toBe(404)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, leftAt: null } })).toBe(1) // learners untouched
  })
})

describe('organization integrity (Phase 5 audit fixes)', () => {
  test('the only admin cannot be demoted by a role change; with a second admin, the change goes through', async () => {
    const s = await school(t)
    const add = (login: string, role: string) => t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login, role })
    const demote = await add('tessa', 'teacher')
    expect([demote.status, demote.body.error.code]).toEqual([409, 'last_admin'])
    expect((await t.prisma.membership.findFirstOrThrow({ where: { organizationId: s.org.id, userId: s.teacher.id } })).role).toBe('admin')
    await register(t, 'second.admin', 'teacher')
    expect((await add('second.admin', 'admin')).status).toBe(201)
    expect((await add('tessa', 'teacher')).status).toBe(201)
    expect((await t.prisma.membership.findFirstOrThrow({ where: { organizationId: s.org.id, userId: s.teacher.id } })).role).toBe('teacher')
  })

  test('removing a member who is the only teacher of a class is refused; once a co-teacher is added, removal works', async () => {
    const s = await school(t)
    const c = await colleague(s)
    const kid = await student(t, 'kid', c.cls.joinCode)
    const remove = () => t.http().delete(`${A}/organizations/${s.org.id}/members/${c.teacher.id}`).set(s.teacher.auth)
    const refused = await remove()
    expect([refused.status, refused.body.error.code]).toEqual([409, 'last_teacher'])
    expect(await t.prisma.classTeacher.count({ where: { classId: c.cls.id } })).toBe(1)
    expect(await t.prisma.membership.count({ where: { organizationId: s.org.id, userId: c.teacher.id } })).toBe(1)
    expect((await t.http().post(`${A}/classes/${c.cls.id}/teachers`).set(c.teacher.auth).send({ userId: s.teacher.id })).status).toBe(204)
    expect((await remove()).status).toBe(204)
    expect((await t.prisma.classTeacher.findMany({ where: { classId: c.cls.id } })).map((x) => x.userId)).toEqual([s.teacher.id])
    expect(await t.prisma.enrollment.count({ where: { classId: c.cls.id, userId: kid.id, leftAt: null } })).toBe(1) // learners untouched
  })

  test('refused removals (last admin, last teacher) change nothing and write no audit event', async () => {
    const s = await school(t)
    const c = await colleague(s)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const snapshot = async () => JSON.stringify({
      memberships: await t.prisma.membership.findMany({ where: { organizationId: s.org.id }, orderBy: { id: 'asc' } }),
      teachers: await t.prisma.classTeacher.findMany({ orderBy: [{ classId: 'asc' }, { userId: 'asc' }] }),
      enrollments: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }),
      audit: await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } }),
    })
    const before = await snapshot()
    // The only admin leaving (self-removal is allowed for everyone else): refused.
    const leave = await t.http().delete(`${A}/organizations/${s.org.id}/members/${s.teacher.id}`).set(s.teacher.auth)
    expect([leave.status, leave.body.error.code]).toEqual([409, 'last_admin'])
    // A member who is the only teacher of a class, removed by the admin or leaving themselves: refused.
    for (const who of [s.teacher, c.teacher]) {
      const r = await t.http().delete(`${A}/organizations/${s.org.id}/members/${c.teacher.id}`).set(who.auth)
      expect([r.status, r.body.error.code]).toEqual([409, 'last_teacher'])
    }
    expect(await snapshot()).toBe(before)
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: kid.id, leftAt: null } })).toBe(1)
  })

  // Phase 5.1: the count-then-write rules run under a per-organization lock. A race is not forced deterministically
  // here; these assert the invariant whatever order the requests run in.
  test('two admins demoting each other at the same time: exactly one succeeds and one admin remains', async () => {
    const s = await school(t)
    const second = await register(t, 'second.admin', 'teacher')
    expect((await t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login: 'second.admin', role: 'admin' })).status).toBe(201)
    const [a, b] = await Promise.all([
      t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login: 'second.admin', role: 'teacher' }),
      t.http().post(`${A}/organizations/${s.org.id}/members`).set(second.auth).send({ login: 'tessa', role: 'teacher' }),
    ])
    const statuses = [a.status, b.status].sort()
    expect(statuses[0]).toBe(201)
    expect([403, 409]).toContain(statuses[1]) // 403 when the loser was demoted first; 409 last_admin otherwise
    expect(await t.prisma.membership.count({ where: { organizationId: s.org.id, role: 'admin' } })).toBe(1)
  })

  test('two co-teachers removing each other, and two concurrent member removals: the class always keeps a teacher', async () => {
    const s = await school(t)
    const c = await colleague(s)
    expect((await t.http().post(`${A}/classes/${s.cls.id}/teachers`).set(s.teacher.auth).send({ userId: c.teacher.id })).status).toBe(204)
    const pair = await Promise.all([
      t.http().delete(`${A}/classes/${s.cls.id}/teachers/${c.teacher.id}`).set(s.teacher.auth),
      t.http().delete(`${A}/classes/${s.cls.id}/teachers/${s.teacher.id}`).set(c.teacher.auth),
    ])
    // The loser gets 409 last_teacher, or 404 when the colleague was removed before their own request was authorized
    // (no relation to the class any more: the outsider answer). Either way the class keeps exactly one teacher.
    const [won, lost] = [...pair].sort((x, y) => x.status - y.status)
    expect(won.status).toBe(204)
    expect([[409, 'last_teacher'], [404, 'not_found']]).toContainEqual([lost.status, lost.body.error.code])
    expect(await t.prisma.classTeacher.count({ where: { classId: s.cls.id } })).toBe(1)
    // Whichever won, the admin teaches the first class again and the colleague leaves it, so only the shared class below
    // decides the outcome.
    await t.http().post(`${A}/classes/${s.cls.id}/teachers`).set(s.teacher.auth).send({ userId: s.teacher.id })
    await t.prisma.classTeacher.deleteMany({ where: { classId: s.cls.id, userId: c.teacher.id } })

    // A class taught only by two members, both removed from the organization at once (their own classes get the admin
    // as a co-teacher first, so only the shared class is at stake).
    const d = await colleague(s, 'ulla')
    for (const own of [c.cls.id, d.cls.id]) expect((await t.http().post(`${A}/classes/${own}/teachers`).set(s.teacher.auth).send({ userId: s.teacher.id })).status).toBe(204)
    const shared = (await t.http().post(`${A}/classes`).set(c.teacher.auth).send({ organizationId: s.org.id, name: 'Shared class' })).body
    expect((await t.http().post(`${A}/classes/${shared.id}/teachers`).set(c.teacher.auth).send({ userId: d.teacher.id })).status).toBe(204)
    const both = await Promise.all([c.teacher.id, d.teacher.id].map((u) => t.http().delete(`${A}/organizations/${s.org.id}/members/${u}`).set(s.teacher.auth)))
    expect(both.map((r) => r.status).sort()).toEqual([204, 409])
    expect(both.find((r) => r.status === 409)!.body.error.code).toBe('last_teacher')
    expect(await t.prisma.classTeacher.count({ where: { classId: shared.id } })).toBe(1)
  })

  test('each membership change writes one audit event with ids only; refusals and no-op changes write none', async () => {
    const s = await school(t)
    const amani = await t.http().post(`${A}/auth/register`).send({ displayName: 'Amani Teacher', username: 'amani.t', email: 'amani.t@example.org', password: PASSWORD, role: 'teacher' })
    expect(amani.status).toBe(201)
    const amaniId = amani.body.user.id
    const events = async () => (await t.prisma.auditEvent.findMany({ where: { organizationId: s.org.id, entity: 'membership' }, orderBy: { at: 'asc' } })).map((e) => e.action)
    const add = (login: string, role: string) => t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login, role })
    const before = await events()

    expect((await add('amani.t@example.org', 'teacher')).status).toBe(201)
    expect((await add('amani.t', 'teacher')).status).toBe(201) // same role: nothing changed, nothing recorded
    expect((await add('amani.t', 'admin')).status).toBe(201)
    expect((await add('amani.t', 'teacher')).status).toBe(201)
    expect((await add('tessa', 'student')).status).toBe(409) // last admin: refused
    expect((await t.http().delete(`${A}/organizations/${s.org.id}/members/${amaniId}`).set(s.teacher.auth)).status).toBe(204)
    expect((await events()).slice(before.length)).toEqual(['membership.added', 'membership.role_changed', 'membership.role_changed', 'membership.removed'])

    const rows = await t.prisma.auditEvent.findMany()
    expect(rows.filter((r) => r.entity === 'membership' && r.organizationId === s.org.id).every((r) => r.actorId === s.teacher.id)).toBe(true)
    const text = JSON.stringify(rows)
    for (const secret of ['amani.t@example.org', '@', PASSWORD, s.teacher.token, 'Amani Teacher']) expect(text).not.toContain(secret)
    // Phase 5.3 WP-1 added one approved column, relatedEntityId (an id, like entityId); Phase 5.5 added `details`
    // (D5.5-15, written only by audit.exported; product owner authorization of 9 November 2026). The set stays exact.
    expect(Object.keys(rows[0]).sort()).toEqual(['action', 'actorId', 'at', 'details', 'entity', 'entityId', 'id', 'ipHash', 'organizationId', 'relatedEntityId'])
  })
})

describe('role changes to student (D5-6)', () => {
  const setRole = (s: Awaited<ReturnType<typeof school>>, login: string, role: string) =>
    t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login, role })
  const roleOf = async (orgId: string, userId: string) => (await t.prisma.membership.findFirstOrThrow({ where: { organizationId: orgId, userId } })).role

  test('a teacher who teaches a class cannot become a student; nothing changes and nothing is recorded', async () => {
    const s = await school(t)
    const c = await colleague(s)
    const kid = await student(t, 'kid', c.cls.joinCode)
    const work = await t.http().post(`${A}/assignments`).set(c.teacher.auth).send({ classId: c.cls.id, title: 'Robot maze', projectType: 'programming' })
    expect(work.status).toBe(201)
    expect((await t.http().post(`${A}/assignments/${work.body.id}/start`).set(kid.auth)).status).toBeLessThan(300) // the learner's project
    const snapshot = async () => JSON.stringify({
      teachers: await t.prisma.classTeacher.findMany({ where: { classId: c.cls.id }, orderBy: { userId: 'asc' } }),
      enrollments: await t.prisma.enrollment.findMany({ where: { classId: c.cls.id }, orderBy: { id: 'asc' } }),
      memberships: await t.prisma.membership.findMany({ where: { organizationId: s.org.id }, orderBy: { id: 'asc' } }),
      classes: await t.prisma.classRoom.findMany({ where: { organizationId: s.org.id }, orderBy: { id: 'asc' } }),
      assignments: await t.prisma.assignment.findMany({ where: { organizationId: s.org.id }, orderBy: { id: 'asc' } }),
      submissions: await t.prisma.submission.findMany({ orderBy: { id: 'asc' } }),
      projects: await t.prisma.project.findMany({ orderBy: { id: 'asc' } }),
      audit: await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } }),
    })
    const before = await snapshot()

    const r = await setRole(s, 'tomas', 'student')
    expect([r.status, r.body.error.code]).toEqual([409, 'teaches_classes'])
    expect(r.body.error.message).toMatch(/teaches 1 class here/)
    // Safe to show: no ids, usernames, emails or other people's details in the refusal.
    for (const leak of [c.teacher.id, c.cls.id, c.cls.name, kid.id, 'tomas', s.teacher.token]) expect(JSON.stringify(r.body)).not.toContain(leak)
    expect(await roleOf(s.org.id, c.teacher.id)).toBe('teacher')
    expect(await t.prisma.classTeacher.count({ where: { classId: c.cls.id, userId: c.teacher.id } })).toBe(1)
    expect(await t.prisma.enrollment.count({ where: { classId: c.cls.id, userId: kid.id, leftAt: null } })).toBe(1)
    expect(await snapshot()).toBe(before) // not one row changed: teaching, enrollments, classes, work, audit log

    // The same rule for an admin who teaches (with another admin, so last_admin does not apply).
    await register(t, 'second.admin', 'teacher')
    expect((await setRole(s, 'second.admin', 'admin')).status).toBe(201)
    expect((await setRole(s, 'tessa', 'student')).body.error.code).toBe('teaches_classes')
    expect(await roleOf(s.org.id, s.teacher.id)).toBe('admin')
    // A staff role change that is not to student is unaffected.
    expect((await setRole(s, 'tomas', 'admin')).status).toBe(201)
  })

  test('a teacher with no class to teach becomes a student; after handing over the class, so does the former teacher', async () => {
    const s = await school(t)
    await register(t, 'nina', 'teacher')
    expect((await setRole(s, 'nina', 'teacher')).status).toBe(201)
    const free = await t.prisma.user.findFirstOrThrow({ where: { username: 'nina' } })
    const changed = await setRole(s, 'nina', 'student')
    expect([changed.status, changed.body.role]).toEqual([201, 'student'])
    expect(await roleOf(s.org.id, free.id)).toBe('student')
    expect((await t.prisma.auditEvent.findMany({ where: { organizationId: s.org.id, entity: 'membership' }, orderBy: { at: 'asc' } })).map((e) => e.action).slice(-1)).toEqual(['membership.role_changed'])

    // Hand-over path: add a co-teacher, remove the teacher from the class (the class keeps a teacher), then the change works.
    const c = await colleague(s)
    expect((await t.http().post(`${A}/classes/${c.cls.id}/teachers`).set(s.teacher.auth).send({ userId: s.teacher.id })).status).toBe(204)
    expect((await t.http().delete(`${A}/classes/${c.cls.id}/teachers/${c.teacher.id}`).set(s.teacher.auth)).status).toBe(204)
    expect((await setRole(s, 'tomas', 'student')).status).toBe(201)
    expect(await roleOf(s.org.id, c.teacher.id)).toBe('student')
    expect(await t.prisma.classTeacher.findMany({ where: { classId: c.cls.id } })).toEqual([expect.objectContaining({ userId: s.teacher.id })])
  })

  test('a role change to student racing a co-teacher assignment never leaves a student teaching a class', async () => {
    const s = await school(t)
    await register(t, 'nina', 'teacher')
    expect((await setRole(s, 'nina', 'teacher')).status).toBe(201)
    const nina = await t.prisma.user.findFirstOrThrow({ where: { username: 'nina' } })
    for (let round = 0; round < 3; round++) {
      const [demote, assign] = await Promise.all([
        setRole(s, 'nina', 'student'),
        t.http().post(`${A}/classes/${s.cls.id}/teachers`).set(s.teacher.auth).send({ userId: nina.id }),
      ])
      const role = await roleOf(s.org.id, nina.id)
      const teaches = await t.prisma.classTeacher.count({ where: { classId: s.cls.id, userId: nina.id } })
      // Exactly one of the two wins: either a student who teaches nothing (assignment 422) or a teacher of the class (409).
      if (role === 'student') expect([teaches, demote.status, assign.status]).toEqual([0, 201, 422])
      else expect([role, teaches, demote.status, assign.status]).toEqual(['teacher', 1, 409, 204])
      // Reset for the next round without touching anything else.
      await t.prisma.classTeacher.deleteMany({ where: { classId: s.cls.id, userId: nina.id } })
      await t.prisma.membership.updateMany({ where: { organizationId: s.org.id, userId: nina.id }, data: { role: 'teacher' } })
    }
  })
})

describe('onboarding regressions', () => {
  test('class-code joining, teacher PIN reset and classroom sign-in still work; a wrong code reveals nothing', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    expect((await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })).body.joined).toBe(false)
    const wrong = await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: 'ZZZZZZ' })
    expect([wrong.status, wrong.body.error.code]).toEqual([404, 'not_found'])
    await t.http().patch(`${A}/classes/${s.cls.id}`).set(s.teacher.auth).send({ classroomSignInEnabled: true })
    const made = (await importCsv(s.teacher, s.cls.id, 'name\nAmani\n', 'onboard-key-01')).body.created[0]
    const reset = await t.http().post(`${A}/classes/${s.cls.id}/students/${made.userId}/credential`).set(s.teacher.auth)
    expect(reset.body.credential).toMatch(/^\d{6}$/)
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: made.userId, pin: made.oneTimeCredential })).status).toBe(401)
    expect((await t.http().post(`${A}/auth/login/class`).send({ code: s.cls.joinCode, userId: made.userId, pin: reset.body.credential })).status).toBe(200)
  })
})
