import { register, school, student, testApp, webContent, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'

async function newProject(who: Account, body: Record<string, unknown> = {}) {
  const r = await t.http().post(`${A}/projects`).set(who.auth).send({ name: 'My page', type: 'programming', content: webContent(), ...body })
  if (r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body as { id: string; ownerId: string; revision: number }
}

/** Two classes in one school and a class in another school, with a student in each. */
async function world() {
  const s = await school(t)
  const other = await school(t, 'otto')
  const classB = (await t.http().post(`${A}/classes`).set(s.teacher.auth).send({ organizationId: s.org.id, name: 'Class B' })).body
  const keza = await student(t, 'keza', s.cls.joinCode)
  const amani = await student(t, 'amani', s.cls.joinCode)
  const bea = await student(t, 'bea', classB.joinCode)
  const omar = await student(t, 'omar', other.cls.joinCode)
  return { s, other, classB, keza, amani, bea, omar }
}

describe('ownership and access', () => {
  test('the owner comes from the session, never from the body', async () => {
    const me = await register(t, 'keza')
    const someone = await register(t, 'amani')
    const smuggled = await t.http().post(`${A}/projects`).set(me.auth).send({ name: 'x', type: 'programming', ownerId: someone.id })
    expect(smuggled.status).toBe(400)
    const p = await newProject(me)
    expect(p.ownerId).toBe(me.id)
    const listed = await t.http().get(`${A}/projects`).set(me.auth)
    expect(listed.body.items.map((x: { id: string }) => x.id)).toEqual([p.id])
    expect((await t.http().get(`${A}/projects`).set(someone.auth)).body.items).toEqual([])
  })

  test('a client-proposed id (offline creation) is kept; a bad or taken id is refused', async () => {
    const me = await register(t, 'keza')
    const p = await newProject(me, { id: 'proj_offline_0001' })
    expect(p.id).toBe('proj_offline_0001')
    expect((await t.http().post(`${A}/projects`).set(me.auth).send({ id: 'proj_offline_0001', name: 'x', type: 'programming' })).status).toBe(409)
    expect((await t.http().post(`${A}/projects`).set(me.auth).send({ id: 'bad id!', name: 'x', type: 'programming' })).status).toBe(422)
  })

  test('private projects: other student, other class, other organization, a teacher — all get 404', async () => {
    const w = await world()
    const p = await newProject(w.keza)
    for (const who of [w.amani, w.bea, w.omar, w.s.teacher, w.other.teacher]) {
      expect((await t.http().get(`${A}/projects/${p.id}`).set(who.auth)).status).toBe(404)
      expect((await t.http().get(`${A}/projects/${p.id}/content`).set(who.auth)).status).toBe(404)
      expect((await t.http().put(`${A}/projects/${p.id}/content`).set(who.auth).send({ content: webContent('hacked') })).status).toBe(404)
      expect((await t.http().delete(`${A}/projects/${p.id}`).set(who.auth)).status).toBe(404)
      expect((await t.http().post(`${A}/projects/${p.id}/duplicate`).set(who.auth)).status).toBe(404)
    }
    // Indistinguishable from a project that does not exist.
    const missing = await t.http().get(`${A}/projects/proj_does_not_exist`).set(w.amani.auth)
    const hidden = await t.http().get(`${A}/projects/${p.id}`).set(w.amani.auth)
    expect(hidden.body.error.message).toBe(missing.body.error.message)
  })

  test('members: an editor may change content but not rename or share; a viewer may only look; a non-member gets 404', async () => {
    const w = await world()
    const p = await newProject(w.keza)
    expect((await t.http().put(`${A}/projects/${p.id}/members/${w.amani.id}`).set(w.keza.auth).send({ permission: 'editor' })).status).toBe(204)
    expect((await t.http().put(`${A}/projects/${p.id}/members/${w.bea.id}`).set(w.keza.auth).send({ permission: 'viewer' })).status).toBe(204)
    // Sharing needs a common organization.
    expect((await t.http().put(`${A}/projects/${p.id}/members/${w.omar.id}`).set(w.keza.auth).send({ permission: 'viewer' })).status).toBe(404)

    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.amani.auth)).body.permission).toBe('editor')
    expect((await t.http().put(`${A}/projects/${p.id}/content`).set(w.amani.auth).send({ content: webContent('by amani') })).status).toBe(200)
    expect((await t.http().patch(`${A}/projects/${p.id}`).set(w.amani.auth).send({ name: 'Mine now' })).status).toBe(403)
    expect((await t.http().put(`${A}/projects/${p.id}/members/${w.bea.id}`).set(w.amani.auth).send({ permission: 'editor' })).status).toBe(403)
    expect((await t.http().delete(`${A}/projects/${p.id}`).set(w.amani.auth)).status).toBe(403)

    expect((await t.http().get(`${A}/projects/${p.id}/content`).set(w.bea.auth)).body.content.page.children[0].properties.text).toBe('by amani')
    expect((await t.http().put(`${A}/projects/${p.id}/content`).set(w.bea.auth).send({ content: webContent('by bea') })).status).toBe(403)

    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.omar.auth)).status).toBe(404)
    // Members see the project in their list; removing a member ends access.
    expect((await t.http().get(`${A}/projects?role=member`).set(w.amani.auth)).body.items).toHaveLength(1)
    expect((await t.http().delete(`${A}/projects/${p.id}/members/${w.amani.id}`).set(w.keza.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.amani.auth)).status).toBe(404)
  })

  test('class visibility: classmates may look, another class and another school may not', async () => {
    const w = await world()
    const p = await newProject(w.keza)
    // Not in a class yet: cannot be shared with one.
    expect((await t.http().patch(`${A}/projects/${p.id}`).set(w.keza.auth).send({ visibility: 'class' })).status).toBe(422)
    await t.http().post(`${A}/classes/${w.s.cls.id}/submissions`).set(w.keza.auth).send({ projectId: p.id })
    expect((await t.http().patch(`${A}/projects/${p.id}`).set(w.keza.auth).send({ visibility: 'class' })).status).toBe(200)
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.amani.auth)).body.permission).toBe('viewer')
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.bea.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.omar.auth)).status).toBe(404)
    expect((await t.http().patch(`${A}/projects/${p.id}`).set(w.keza.auth).send({ visibility: 'public' })).status).toBe(403)
  })

  test('a teacher reads what was handed in (the submission version), not the working copy', async () => {
    const w = await world()
    const p = await newProject(w.keza)
    const sub = await t.http().post(`${A}/classes/${w.s.cls.id}/submissions`).set(w.keza.auth).send({ projectId: p.id })
    expect(sub.status).toBe(201)
    await t.http().put(`${A}/projects/${p.id}/content`).set(w.keza.auth).send({ content: webContent('after hand-in') })
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.s.teacher.auth)).body.permission).toBe('teacher')
    expect((await t.http().get(`${A}/projects/${p.id}/content`).set(w.s.teacher.auth)).status).toBe(404)
    const seen = await t.http().get(`${A}/submissions/${sub.body.id}`).set(w.s.teacher.auth)
    expect(seen.body.content.page.children[0].properties.text).toBe('Hello')
    const versions = await t.http().get(`${A}/projects/${p.id}/versions`).set(w.s.teacher.auth)
    expect(versions.body.items.map((v: { kind: string }) => v.kind)).toEqual(['submission'])
    expect((await t.http().get(`${A}/submissions/${sub.body.id}`).set(w.other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/submissions/${sub.body.id}`).set(w.amani.auth)).status).toBe(404)
  })

  test('a project handed in to two classes stays readable by both teachers', async () => {
    const w = await world()
    const both = await student(t, 'both', w.s.cls.joinCode)
    await t.http().post(`${A}/classes/join`).set(both.auth).send({ code: w.classB.joinCode })
    const coTeacher = await register(t, 'cote', 'teacher')
    await t.http().post(`${A}/organizations/${w.s.org.id}/members`).set(w.s.teacher.auth).send({ login: 'cote', role: 'teacher' })
    await t.http().post(`${A}/classes/${w.classB.id}/teachers`).set(w.s.teacher.auth).send({ userId: coTeacher.id })
    const p = await newProject(both)
    await t.http().post(`${A}/classes/${w.s.cls.id}/submissions`).set(both.auth).send({ projectId: p.id })
    await t.http().post(`${A}/classes/${w.classB.id}/submissions`).set(both.auth).send({ projectId: p.id })
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.s.teacher.auth)).body.permission).toBe('teacher')
    expect((await t.http().get(`${A}/projects/${p.id}`).set(coTeacher.auth)).body.permission).toBe('teacher')
  })
})

describe('content', () => {
  test('invalid content is refused with 422 and the stored copy is untouched', async () => {
    const me = await register(t, 'keza')
    const p = await newProject(me)
    const bad = [
      { kind: 'combined', v: 1 },
      { kind: 'nonsense', v: 1 },
      { kind: 'combined', v: 99, definition: { schemaVersion: 1, modules: ['web'], connections: [] }, page: { id: 'root', type: 'root' } },
      { kind: 'iot', v: 1, project: { devices: [] }, program: [], widgets: [] }, // iot content in a web project
      { kind: 'combined', v: 1, definition: { schemaVersion: 1, modules: ['rocket'], connections: [] }, page: { id: 'root', type: 'root' } },
      'just a string',
      [1, 2, 3],
    ]
    for (const content of bad) {
      const r = await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).send({ content })
      expect([r.status, r.body.error?.code]).toEqual([422, 'content_invalid'])
    }
    let deep: Record<string, unknown> = {}
    const top = { ...webContent(), extra: deep }
    for (let i = 0; i < 80; i++) { const next = {}; deep.x = next; deep = next }
    expect((await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).send({ content: top })).status).toBe(422)
    expect((await t.http().post(`${A}/projects`).set(me.auth).send({ name: 'x', type: 'programming', content: { kind: 'ai', v: 1 } })).status).toBe(422)
    const stored = await t.http().get(`${A}/projects/${p.id}/content`).set(me.auth)
    expect(stored.body.content).toEqual(webContent())
    expect(stored.body.revision).toBe(p.revision)
  })

  test('malformed JSON and oversized content get clear errors', async () => {
    const me = await register(t, 'keza')
    const p = await newProject(me)
    const malformed = await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).set('Content-Type', 'application/json').send('{"content": {"kind": "combined",')
    expect(malformed.status).toBe(400)
    expect(malformed.body.error.code).toBeTruthy()
    const big = { ...webContent(), parts: { blob: 'x'.repeat(2 * 1024 * 1024 + 10) } }
    const tooBig = await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).send({ content: big })
    expect(tooBig.status).toBe(413)
  })

  test('content is stored exactly as sent (no silent normalisation)', async () => {
    const me = await register(t, 'keza')
    const p = await newProject(me)
    const content = { ...webContent('Exact'), parts: { future: { keep: [1, 'two', null, { deep: true }] } } }
    await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).send({ content })
    expect((await t.http().get(`${A}/projects/${p.id}/content`).set(me.auth)).body.content).toEqual(content)
  })
})

describe('revisions, versions and conflicts', () => {
  test('a save based on an old revision is refused with the current copy (nothing overwritten)', async () => {
    const me = await register(t, 'keza')
    const p = await newProject(me)
    const r1 = await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).set('If-Match', `"${p.revision}"`).send({ content: webContent('device A') })
    expect(r1.status).toBe(200)
    expect(r1.body.revision).toBe(p.revision + 1)
    const stale = await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).set('If-Match', `"${p.revision}"`).send({ content: webContent('device B') })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('stale_revision')
    expect(stale.body.error.revision).toBe(r1.body.revision)
    expect(stale.body.error.content.page.children[0].properties.text).toBe('device A')
    expect((await t.http().get(`${A}/projects/${p.id}/content`).set(me.auth)).body.content.page.children[0].properties.text).toBe('device A')
    const head = await t.http().get(`${A}/projects/${p.id}`).set(me.auth)
    expect(head.headers.etag).toBe(`"${r1.body.revision}"`)
  })

  test('checkpoint, then restore: the content comes back and the replaced work is kept as a restore version', async () => {
    const me = await register(t, 'keza')
    const p = await newProject(me)
    const cp = await t.http().post(`${A}/projects/${p.id}/versions`).set(me.auth).send({ label: 'Before experiment' })
    expect(cp.status).toBe(201)
    expect(cp.body).toMatchObject({ number: 1, kind: 'checkpoint', label: 'Before experiment' })
    await t.http().put(`${A}/projects/${p.id}/content`).set(me.auth).send({ content: webContent('experiment') })
    const r = await t.http().post(`${A}/projects/${p.id}/versions/${cp.body.id}/restore`).set(me.auth)
    expect(r.status).toBe(200)
    expect((await t.http().get(`${A}/projects/${p.id}/content`).set(me.auth)).body.content.page.children[0].properties.text).toBe('Hello')
    const versions = (await t.http().get(`${A}/projects/${p.id}/versions`).set(me.auth)).body.items
    expect(versions.map((v: { kind: string }) => v.kind)).toEqual(['restore', 'checkpoint'])
    const kept = await t.http().get(`${A}/projects/${p.id}/versions/${versions[0].id}`).set(me.auth)
    expect(kept.body.content.page.children[0].properties.text).toBe('experiment')
    // A version of another project cannot be restored here.
    const other = await newProject(me)
    expect((await t.http().post(`${A}/projects/${other.id}/versions/${cp.body.id}/restore`).set(me.auth)).status).toBe(404)
  })

  test('old checkpoints are pruned, hand-ins are kept forever', async () => {
    const s = await school(t)
    const me = await student(t, 'keza', s.cls.joinCode)
    const p = await newProject(me)
    await t.http().post(`${A}/classes/${s.cls.id}/submissions`).set(me.auth).send({ projectId: p.id })
    for (let i = 0; i < 23; i++) await t.http().post(`${A}/projects/${p.id}/versions`).set(me.auth).send({ label: `cp ${i}` })
    const all = await t.prisma.projectVersion.findMany({ where: { projectId: p.id } })
    expect(all.filter((v) => v.kind === 'checkpoint')).toHaveLength(20)
    expect(all.filter((v) => v.kind === 'submission')).toHaveLength(1)
  })

  test('duplicate makes a private personal copy with no class, members or history', async () => {
    const w = await world()
    const p = await newProject(w.keza)
    await t.http().put(`${A}/projects/${p.id}/members/${w.amani.id}`).set(w.keza.auth).send({ permission: 'viewer' })
    await t.http().post(`${A}/classes/${w.s.cls.id}/submissions`).set(w.keza.auth).send({ projectId: p.id })
    const copy = await t.http().post(`${A}/projects/${p.id}/duplicate`).set(w.amani.auth)
    expect(copy.status).toBe(201)
    expect(copy.body).toMatchObject({ ownerId: w.amani.id, name: 'My page copy', classId: null, organizationId: null, assignmentId: null, members: [], visibility: 'private', currentVersion: 0 })
    expect((await t.http().get(`${A}/projects/${copy.body.id}/content`).set(w.amani.auth)).body.content).toEqual(webContent())
    // The teacher (who may only read the hand-in) cannot copy the working project.
    expect((await t.http().post(`${A}/projects/${p.id}/duplicate`).set(w.s.teacher.auth)).status).toBe(404)
  })

  test('deleting is soft and only for the owner; a deleted project is gone for everyone', async () => {
    const w = await world()
    const p = await newProject(w.keza)
    await t.http().put(`${A}/projects/${p.id}/members/${w.amani.id}`).set(w.keza.auth).send({ permission: 'editor' })
    expect((await t.http().delete(`${A}/projects/${p.id}`).set(w.keza.auth)).status).toBe(204)
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.keza.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/projects/${p.id}`).set(w.amani.auth)).status).toBe(404)
    expect(await t.prisma.project.findUnique({ where: { id: p.id } })).toMatchObject({ deletedAt: expect.any(Date) })
  })
})
