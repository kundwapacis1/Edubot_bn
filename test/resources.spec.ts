import { account, PASSWORD, register, school, student, testApp, wipe, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'
const content = { purpose: 'Teach the lesson', objectives: ['Explain the idea'], materials: ['Paper'], activities: ['Build an example'], assessment: 'Learner explains it', answerGuidance: 'Accept a clear explanation', teacherNotes: 'Use pairs' }

async function platformAdmin() {
  const a = await register(t, `admin${Date.now()}`, 'teacher')
  await t.prisma.user.update({ where: { id: a.id }, data: { role: 'platform_admin' } })
  return a
}

describe('curriculum resources', () => {
  test('creates, validates, lists and protects an unpublished resource by organization', async () => {
    const s = await school(t, 'author')
    const other = await school(t, 'other')
    const created = await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'guide', unitId: 'AI-G4-U2', organizationId: s.org.id, title: 'Animal guide', content })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ status: 'draft', revision: 1, approvedById: null, publishedAt: null })
    expect((await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'guide', unitId: 'not-a-unit', organizationId: s.org.id, title: 'Bad', content })).status).toBe(422)
    expect((await t.http().get(`${A}/resources`).set(other.teacher.auth).query({ organizationId: s.org.id })).status).toBe(404)
    expect((await t.http().get(`${A}/resources/${created.body.id}`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/resources`).set(s.teacher.auth).query({ search: 'animal', type: 'guide', status: 'draft' })).body.items).toHaveLength(1)
  })

  test('only explicitly assigned Platform Managers can approve, reject or publish', async () => {
    const s = await school(t, 'lifecycle')
    const admin = await platformAdmin()
    const manager = await register(t, 'manager', 'teacher')
    const draft = await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'workbook', unitId: 'AI-G4-U2', organizationId: s.org.id, title: 'Workbook', content })
    expect((await t.http().post(`${A}/resources/${draft.body.id}/approve`).set(admin.auth)).status).toBe(403)
    expect((await t.http().post(`${A}/resources/${draft.body.id}/publish`).set(manager.auth)).status).toBe(403)
    expect((await t.http().post(`${A}/platform-managers`).set(admin.auth).send({ login: 'manager' })).status).toBe(201)
    expect((await t.http().get(`${A}/platform-managers/me`).set(manager.auth)).body).toEqual({ isPlatformManager: true })
    expect((await t.http().post(`${A}/resources/${draft.body.id}/approve`).set(manager.auth)).status).toBe(409)
    expect((await t.http().post(`${A}/resources/${draft.body.id}/submit`).set(s.teacher.auth)).status).toBe(201)
    const approved = await t.http().post(`${A}/resources/${draft.body.id}/approve`).set(manager.auth)
    expect(approved.status).toBe(201)
    expect(approved.body).toMatchObject({ status: 'approved', approvedById: manager.id })
    const published = await t.http().post(`${A}/resources/${draft.body.id}/publish`).set(manager.auth)
    expect(published.status).toBe(201)
    expect(published.body).toMatchObject({ status: 'published', publishedById: manager.id })
    const events = await t.prisma.curriculumResourceEventRecord.findMany({ where: { resourceId: draft.body.id }, orderBy: { createdAt: 'asc' } })
    expect(events.map((e) => e.event)).toEqual(['created', 'submitted', 'approved', 'published'])
  })

  test('rejects with feedback and material edits require reapproval with stale revision protection', async () => {
    const s = await school(t, 'edit')
    const admin = await platformAdmin()
    const manager = await register(t, 'reviewer', 'teacher')
    await t.http().post(`${A}/platform-managers`).set(admin.auth).send({ login: 'reviewer' })
    const draft = await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'guide', unitId: 'AI-G4-U2', organizationId: s.org.id, title: 'Guide', content })
    await t.http().post(`${A}/resources/${draft.body.id}/submit`).set(s.teacher.auth)
    const rejected = await t.http().post(`${A}/resources/${draft.body.id}/reject`).set(manager.auth).send({ reason: 'Add clearer assessment guidance.' })
    expect(rejected.status).toBe(201)
    expect(rejected.body).toMatchObject({ status: 'rejected', rejectionReason: 'Add clearer assessment guidance.' })
    const edited = await t.http().patch(`${A}/resources/${draft.body.id}`).set(s.teacher.auth).send({ expectedRevision: rejected.body.revision, content: { ...content, purpose: 'Updated lesson' } })
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ status: 'draft', approvedById: null, publishedAt: null })
    expect((await t.http().patch(`${A}/resources/${draft.body.id}`).set(s.teacher.auth).send({ expectedRevision: rejected.body.revision, content })).status).toBe(409)
  })

  test('unapproved resources cannot be exposed to students and deletion is recoverable', async () => {
    const s = await school(t, 'visibility')
    const learner = await register(t, 'learner')
    const created = await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'guide', unitId: 'AI-G4-U2', organizationId: s.org.id, title: 'Private guide', content })
    expect((await t.http().get(`${A}/resources`).set(learner.auth).query({ organizationId: s.org.id })).status).toBe(404)
    expect((await t.http().delete(`${A}/resources/${created.body.id}`).set(s.teacher.auth)).status).toBe(200)
    expect((await t.http().get(`${A}/resources/${created.body.id}`).set(s.teacher.auth)).status).toBe(404)
    expect((await t.http().post(`${A}/resources/${created.body.id}/restore`).set(s.teacher.auth)).status).toBe(201)
  })

  test('authorized users can discover archived resources and restore them, while outsiders cannot', async () => {
    const s = await school(t, 'archive-discovery')
    const other = await school(t, 'archive-outsider')
    const created = await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'guide', unitId: 'AI-G4-U2', organizationId: s.org.id, title: 'Recoverable guide', content })
    expect((await t.http().delete(`${A}/resources/${created.body.id}`).set(s.teacher.auth)).status).toBe(200)
    const archived = await t.http().get(`${A}/resources`).query({ includeArchived: true }).set(s.teacher.auth)
    expect(archived.status).toBe(200)
    expect(archived.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.id, archivedAt: expect.any(String) })]))
    expect((await t.http().get(`${A}/resources`).query({ includeArchived: true, organizationId: s.org.id }).set(other.teacher.auth)).status).toBe(404)
    const restored = await t.http().post(`${A}/resources/${created.body.id}/restore`).set(s.teacher.auth)
    expect(restored.status).toBe(201)
    expect(restored.body).toMatchObject({ status: 'draft', archivedAt: null })
    expect((await t.http().get(`${A}/resources`).set(s.teacher.auth)).body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.id, status: 'draft', archivedAt: null })]))
  })

  test('the query string the client sends (includeArchived=1 or =true) finds archived resources; the default does not', async () => {
    const s = await school(t, 'archive-query')
    const other = await school(t, 'archive-query-outsider')
    const learner = await student(t, 'archive-query-learner', s.cls.joinCode)
    const created = await t.http().post(`${A}/resources`).set(s.teacher.auth).send({ type: 'guide', unitId: 'AI-G4-U2', organizationId: s.org.id, title: 'Query guide', content })
    expect((await t.http().delete(`${A}/resources/${created.body.id}`).set(s.teacher.auth)).status).toBe(200)
    const ids = (res: { body: { items: { id: string }[] } }) => res.body.items.map((r) => r.id)

    expect(ids(await t.http().get(`${A}/resources`).set(s.teacher.auth))).not.toContain(created.body.id)
    for (const flag of ['1', 'true']) {
      const res = await t.http().get(`${A}/resources?includeArchived=${flag}`).set(s.teacher.auth)
      expect(res.status).toBe(200)
      expect(res.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.id, archivedAt: expect.any(String) })]))
    }
    expect(ids(await t.http().get(`${A}/resources?includeArchived=0`).set(s.teacher.auth))).not.toContain(created.body.id)

    // Asking for archived resources never widens who can see them.
    expect(ids(await t.http().get(`${A}/resources?includeArchived=1`).set(learner.auth))).not.toContain(created.body.id)
    expect((await t.http().get(`${A}/resources?includeArchived=1&organizationId=${s.org.id}`).set(other.teacher.auth)).status).toBe(404)
    expect(ids(await t.http().get(`${A}/resources?includeArchived=1`).set(other.teacher.auth))).not.toContain(created.body.id)
    expect((await t.http().get(`${A}/resources?includeArchived=1`)).status).toBe(401)
    expect((await t.http().post(`${A}/resources/${created.body.id}/restore`).set(other.teacher.auth)).status).toBe(404)

    // Restore, then confirm from a separate sign-in session that the resource is active and no longer archived.
    expect((await t.http().post(`${A}/resources/${created.body.id}/restore`).set(s.teacher.auth)).status).toBe(201)
    const second = account(await t.http().post(`${A}/auth/login`).send({ login: 'archive-query', password: PASSWORD }))
    expect(second.token).not.toBe(s.teacher.token)
    expect((await t.http().get(`${A}/resources`).set(second.auth)).body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.id, status: 'draft', archivedAt: null })]))
  })
})
