// Phase 5.3 WP-1: learner and class lifecycle audit events. Each event names the actor (the authenticated caller), a
// primary subject and a related subject; it is written in the same transaction as the change it records, so both
// commit or neither does; refused, failed and no-op requests record nothing; nothing secret is stored.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AuditService } from '../src/audit/audit.service'
import { PASSWORD, register, school, student, testApp, wipe, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })
afterEach(() => { jest.restoreAllMocks() })

const A = '/api/v1'
const LIFECYCLE = /^(enrollment\.(joined|rejoined|removed|left)|class\.(archived|restored|code_rotated|join_code_enabled|join_code_disabled|sign_in_enabled|sign_in_disabled))$/

/** Lifecycle events only (other events, e.g. sign-ins and class.created, are not part of WP-1). */
async function lifecycle() {
  const rows = await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } })
  return rows.filter((r) => LIFECYCLE.test(r.action))
}
/**
 * The lifecycle events written since the previous call. Events of one transaction share their timestamp and ids are
 * random, so order is only meaningful between steps: within one step the events are sorted by action.
 */
function recorder() {
  const seen = new Set<string>()
  return async () => {
    const fresh = (await lifecycle()).filter((r) => !seen.has(r.id)).sort((a, b) => a.action.localeCompare(b.action))
    for (const r of fresh) seen.add(r.id)
    return fresh
  }
}
const shape = (r: { action: string; actorId: string | null; entity: string; entityId: string | null; relatedEntityId: string | null; organizationId: string | null }) =>
  ({ action: r.action, actorId: r.actorId, entity: r.entity, entityId: r.entityId, relatedEntityId: r.relatedEntityId, organizationId: r.organizationId })
const patch = (cls: string, who: { auth: { Authorization: string } }, body: object) => t.http().patch(`${A}/classes/${cls}`).set(who.auth).send(body)

describe('lifecycle events: actor, primary and related subject', () => {
  test('join, repeated join, leave, repeated leave, rejoin after leaving and after removal', async () => {
    const s = await school(t)
    const kid = await register(t, 'kid')
    const next = recorder()
    const join = () => t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })
    const leave = () => t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(kid.auth)
    const remove = () => t.http().delete(`${A}/classes/${s.cls.id}/students/${kid.id}`).set(s.teacher.auth)
    const learner = { entity: 'user', entityId: kid.id, relatedEntityId: s.cls.id, organizationId: s.org.id }
    const steps: [() => Promise<{ status: number; body: { joined?: boolean } }>, number, string | null, string | null][] = [
      [join, 200, 'enrollment.joined', kid.id],
      [join, 200, null, null], // already enrolled: nothing changed, nothing recorded
      [leave, 204, 'enrollment.left', kid.id],
      [leave, 204, null, null], // left already: no second event
      [join, 200, 'enrollment.rejoined', kid.id],
      [remove, 204, 'enrollment.removed', s.teacher.id], // the actor is the teacher, the subject the learner
      [remove, 404, null, null], // not enrolled any more: refused, nothing recorded
      [join, 200, 'enrollment.rejoined', kid.id],
    ]
    for (const [send, status, action, actorId] of steps) {
      const res = await send()
      expect([action, res.status]).toEqual([action, status])
      const fresh = await next()
      expect(fresh.map(shape)).toEqual(action ? [{ action, actorId, ...learner }] : [])
      for (const r of fresh) { expect(r.at).toBeInstanceOf(Date); expect(r.id).toMatch(/^aud_/); expect(r.ipHash).toBeNull() }
    }
  })

  test('the class teacher "joining" with the code records nothing', async () => {
    const s = await school(t)
    expect((await t.http().post(`${A}/classes/join`).set(s.teacher.auth).send({ code: s.cls.joinCode })).body.joined).toBe(false)
    expect(await lifecycle()).toEqual([])
  })

  test('class settings: one event per real change; asking for the current state, renaming and the grade record nothing', async () => {
    const s = await school(t)
    const next = recorder()
    const steps: [object, string[]][] = [
      [{ archived: true }, ['class.archived']], [{ archived: true }, []], [{ archived: false }, ['class.restored']], [{ archived: false }, []],
      [{ joinCodeEnabled: false }, ['class.join_code_disabled']], [{ joinCodeEnabled: false }, []], [{ joinCodeEnabled: true }, ['class.join_code_enabled']],
      [{ classroomSignInEnabled: true }, ['class.sign_in_enabled']], [{ classroomSignInEnabled: true }, []], [{ classroomSignInEnabled: false }, ['class.sign_in_disabled']],
      [{ name: 'Renamed class', grade: 'P6' }, []],
      // Several settings at once: one event each (sorted by action here).
      [{ archived: true, joinCodeEnabled: false, classroomSignInEnabled: true }, ['class.archived', 'class.join_code_disabled', 'class.sign_in_enabled']],
    ]
    const cls = { actorId: s.teacher.id, entity: 'class', entityId: s.cls.id, relatedEntityId: s.org.id, organizationId: s.org.id }
    for (const [body, actions] of steps) {
      expect([body, (await patch(s.cls.id, s.teacher, body)).status]).toEqual([body, 200])
      expect([body, (await next()).map(shape)]).toEqual([body, actions.map((action) => ({ action, ...cls }))])
    }
    // The change itself still happened exactly as before WP-1.
    const row = await t.prisma.classRoom.findUniqueOrThrow({ where: { id: s.cls.id } })
    expect([!!row.archivedAt, row.joinCodeEnabled, row.classroomSignInEnabled, row.name, row.grade]).toEqual([true, false, true, 'Renamed class', 'P6'])
  })

  test('rotating the join code records the change but never a code; the old code stops working, the new one joins', async () => {
    const s = await school(t)
    const rotated = await t.http().post(`${A}/classes/${s.cls.id}/join-code`).set(s.teacher.auth)
    expect(rotated.status).toBe(200)
    const events = await lifecycle()
    expect(events.map(shape)).toEqual([{ action: 'class.code_rotated', actorId: s.teacher.id, entity: 'class', entityId: s.cls.id, relatedEntityId: s.org.id, organizationId: s.org.id }])
    const all = JSON.stringify(await t.prisma.auditEvent.findMany())
    for (const code of [s.cls.joinCode, rotated.body.joinCode]) expect(all).not.toContain(code)
    const kid = await register(t, 'kid')
    expect((await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })).status).toBe(404)
    expect((await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: rotated.body.joinCode })).body.joined).toBe(true)
  })

  test('an org admin who does not teach the class is recorded as the actor', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const admin = await register(t, 'adm', 'teacher')
    await t.http().post(`${A}/organizations/${s.org.id}/members`).set(s.teacher.auth).send({ login: 'adm', role: 'admin' })
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/students/${kid.id}`).set(admin.auth)).status).toBe(204)
    expect((await lifecycle()).filter((r) => r.action === 'enrollment.removed').map((r) => r.actorId)).toEqual([admin.id])
  })
})

describe('the event and the change commit together', () => {
  /** Every lifecycle route, with the state it changes, so a failed audit write can be shown to leave that state alone. */
  async function scenario() {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const left = await student(t, 'left', s.cls.joinCode)
    await t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(left.auth)
    const fresh = await register(t, 'fresh')
    const state = async () => JSON.stringify({
      cls: await t.prisma.classRoom.findUniqueOrThrow({ where: { id: s.cls.id } }),
      enrollments: await t.prisma.enrollment.findMany({ orderBy: { id: 'asc' } }),
      memberships: await t.prisma.membership.findMany({ orderBy: { id: 'asc' } }),
      audit: await t.prisma.auditEvent.findMany({ orderBy: { id: 'asc' } }),
    })
    return { s, kid, left, fresh, state }
  }

  test('when the audit write fails, the lifecycle change is rolled back (every lifecycle route)', async () => {
    const { s, kid, left, fresh, state } = await scenario()
    const audit = t.app.get(AuditService)
    const requests: [string, () => Promise<{ status: number }>][] = [
      ['join', () => t.http().post(`${A}/classes/join`).set(fresh.auth).send({ code: s.cls.joinCode })],
      ['rejoin', () => t.http().post(`${A}/classes/join`).set(left.auth).send({ code: s.cls.joinCode })],
      ['leave', () => t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(kid.auth)],
      ['remove', () => t.http().delete(`${A}/classes/${s.cls.id}/students/${kid.id}`).set(s.teacher.auth)],
      ['archive', () => patch(s.cls.id, s.teacher, { archived: true })],
      ['code off', () => patch(s.cls.id, s.teacher, { joinCodeEnabled: false })],
      ['sign-in on', () => patch(s.cls.id, s.teacher, { classroomSignInEnabled: true })],
      ['rotate', () => t.http().post(`${A}/classes/${s.cls.id}/join-code`).set(s.teacher.auth)],
    ]
    for (const [name, send] of requests) {
      const before = await state()
      const spy = jest.spyOn(audit, 'recordLifecycle').mockRejectedValueOnce(new Error('audit store unavailable'))
      const res = await send()
      expect([name, res.status]).toEqual([name, 500])
      expect(spy).toHaveBeenCalledTimes(1)
      expect([name, await state()]).toEqual([name, before]) // class row, enrollments, memberships and audit unchanged
      spy.mockRestore()
    }
    // With the audit store back, the same requests succeed and are recorded.
    const next = recorder()
    await next()
    expect((await t.http().post(`${A}/classes/join`).set(fresh.auth).send({ code: s.cls.joinCode })).body.joined).toBe(true)
    expect((await next()).map((r) => r.action)).toEqual(['enrollment.joined'])
    expect((await patch(s.cls.id, s.teacher, { archived: true })).status).toBe(200)
    expect((await next()).map((r) => r.action)).toEqual(['class.archived'])
  })

  test('a failed lifecycle change (refused by its own rules) records nothing', async () => {
    const s = await school(t)
    const outsider = await register(t, 'outsider')
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/students/${outsider.id}`).set(s.teacher.auth)).status).toBe(404) // not enrolled
    expect((await t.http().post(`${A}/classes/join`).set(outsider.auth).send({ code: 'ZZZZZZ' })).status).toBe(404) // wrong code
    await patch(s.cls.id, s.teacher, { joinCodeEnabled: false })
    const beforeDisabled = (await lifecycle()).length
    expect((await t.http().post(`${A}/classes/join`).set(outsider.auth).send({ code: s.cls.joinCode })).status).toBe(404) // disabled code
    expect((await t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(outsider.auth)).status).toBe(404) // never in it
    expect((await lifecycle()).length).toBe(beforeDisabled)
    expect((await lifecycle()).map((r) => r.action)).toEqual(['class.join_code_disabled'])
  })

  test('simultaneous identical requests record one event (re-join, archive, leave)', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    await t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(kid.auth)
    const rejoins = await Promise.all([1, 2, 3].map(() => t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })))
    expect(rejoins.map((r) => r.status)).toEqual([200, 200, 200])
    const archives = await Promise.all([1, 2, 3].map(() => patch(s.cls.id, s.teacher, { archived: true })))
    expect(archives.map((r) => r.status)).toEqual([200, 200, 200])
    await patch(s.cls.id, s.teacher, { archived: false })
    const leaves = await Promise.all([1, 2].map(() => t.http().delete(`${A}/classes/${s.cls.id}/enrollment`).set(kid.auth)))
    expect(leaves.map((r) => r.status)).toEqual([204, 204])
    const actions = (await lifecycle()).map((r) => r.action)
    expect(actions.filter((a) => a === 'enrollment.rejoined')).toHaveLength(1)
    expect(actions.filter((a) => a === 'class.archived')).toHaveLength(1)
    expect(actions.filter((a) => a === 'enrollment.left')).toHaveLength(2) // the first leave and one of the two parallel ones
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: kid.id } })).toBe(1)
  })
})

describe('security', () => {
  test('refused callers (a learner, a teacher of another organization) change nothing and record nothing', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const other = await school(t, 'otto')
    const before = (await lifecycle()).length
    for (const [who, status] of [[kid, 403], [other.teacher, 404]] as const) {
      expect((await patch(s.cls.id, who, { archived: true })).status).toBe(status)
      expect((await patch(s.cls.id, who, { joinCodeEnabled: false })).status).toBe(status)
      expect((await t.http().post(`${A}/classes/${s.cls.id}/join-code`).set(who.auth)).status).toBe(status)
      expect((await t.http().delete(`${A}/classes/${s.cls.id}/students/${kid.id}`).set(who.auth)).status).toBe(status)
    }
    // A learner of org A cannot be removed through a class of org B (the learner is not in it): nothing recorded.
    expect((await t.http().delete(`${A}/classes/${other.cls.id}/students/${kid.id}`).set(other.teacher.auth)).status).toBe(404)
    expect((await lifecycle()).length).toBe(before)
    expect((await t.prisma.classRoom.findUniqueOrThrow({ where: { id: s.cls.id } })).archivedAt).toBeNull()
    expect(await t.prisma.enrollment.count({ where: { classId: s.cls.id, userId: kid.id, leftAt: null } })).toBe(1)
  })

  test('the actor and organization cannot be supplied by the caller: extra body fields are refused; the event names the signed-in user', async () => {
    const s = await school(t)
    const kid = await register(t, 'kid')
    const other = await school(t, 'otto')
    const forged = { actorId: s.teacher.id, organizationId: other.org.id, relatedEntityId: other.cls.id }
    expect((await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode, ...forged })).status).toBe(400)
    expect((await patch(s.cls.id, s.teacher, { archived: true, ...forged })).status).toBe(400)
    expect(await lifecycle()).toEqual([])
    await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })
    expect((await lifecycle()).map(shape)).toEqual([{ action: 'enrollment.joined', actorId: kid.id, entity: 'user', entityId: kid.id, relatedEntityId: s.cls.id, organizationId: s.org.id }])
  })

  test('no route reads, changes or deletes audit events, and the application never updates or deletes them', async () => {
    const s = await school(t)
    for (const path of ['/audit', '/audit-events', `/audit-events/x`, `/organizations/${s.org.id}/audit`]) {
      // Phase 5.5 (D5.5-12): the organization's admin viewer now exists — GET by the creator/admin answers 200. Every
      // other expectation here is unchanged (no other read route; no change or delete route anywhere).
      for (const method of ['get', 'patch', 'delete'] as const) expect((await t.http()[method](`${A}${path}`).set(s.teacher.auth)).status).toBe(path === `/organizations/${s.org.id}/audit` && method === 'get' ? 200 : 404)
    }
    const files: string[] = []
    const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p) } }
    walk(join(__dirname, '..', 'src'))
    for (const f of files) expect([f, /auditEvent\.(update|updateMany|upsert|delete|deleteMany)\b/.test(readFileSync(f, 'utf8'))]).toEqual([f, false])
  })

  test('events hold ids only: no names, usernames, join codes, PINs, passwords or tokens', async () => {
    const s = await school(t)
    const created = (await t.http().post(`${A}/classes/${s.cls.id}/students`).set(s.teacher.auth).send({ learners: [{ displayName: 'Keza Uwase' }] })).body.created[0]
    const kid = await register(t, 'amani.k')
    await t.http().post(`${A}/classes/join`).set(kid.auth).send({ code: s.cls.joinCode })
    await t.http().delete(`${A}/classes/${s.cls.id}/students/${created.user.id}`).set(s.teacher.auth)
    // Rotate before archiving: since WP-3 an archived class refuses a rotation (409 class_archived).
    const rotated = (await t.http().post(`${A}/classes/${s.cls.id}/join-code`).set(s.teacher.auth)).body.joinCode
    expect(rotated).toEqual(expect.any(String))
    await patch(s.cls.id, s.teacher, { classroomSignInEnabled: true, archived: true })
    const text = JSON.stringify(await lifecycle())
    for (const secret of ['Keza Uwase', created.user.username, created.oneTimeCredential, 'amani.k', PASSWORD, kid.token, s.teacher.token, s.cls.joinCode, rotated, s.cls.name]) {
      expect(text).not.toContain(secret)
    }
  })
})
