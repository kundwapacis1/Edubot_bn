// Teaching and learning records (Phase 2 stage I): assignments, progress, challenges and AI data are stored on the server,
// authorized like everything else (404 for what the caller may not see), and never trust XP or ownership from the client.
import { randomUUID } from 'node:crypto'
import { register, school, student, testApp, webContent, wipe, type Account, type TestApp } from './helpers'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

const A = '/api/v1'
const utcDay = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10)

describe('assignments', () => {
  async function setup() {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const a = await t.http().post(`${A}/assignments`).set(s.teacher.auth).send({ classId: s.cls.id, title: 'My first page', projectType: 'programming' })
    expect(a.status).toBe(201)
    return { ...s, kid, assignment: a.body }
  }

  test('start creates the project once; hand-in snapshots a version; the teacher sees progress and reviews', async () => {
    const { teacher, kid, assignment } = await setup()
    const listed = await t.http().get(`${A}/assignments`).set(kid.auth)
    expect(listed.body.items.map((i: any) => [i.id, i.myStatus])).toEqual([[assignment.id, 'not_started']])

    const started = await t.http().post(`${A}/assignments/${assignment.id}/start`).set(kid.auth)
    const again = await t.http().post(`${A}/assignments/${assignment.id}/start`).set(kid.auth)
    expect([started.status, again.body.id]).toEqual([200, started.body.id])
    expect(started.body).toMatchObject({ ownerId: kid.id, assignmentId: assignment.id, classId: assignment.classId })

    const sub = await t.http().post(`${A}/assignments/${assignment.id}/submissions`).set(kid.auth).send({ projectId: started.body.id })
    expect(sub.status).toBe(201)
    expect(sub.body).toMatchObject({ status: 'submitted', ownerId: kid.id, late: false })
    expect(await t.prisma.projectVersion.findUniqueOrThrow({ where: { id: sub.body.versionId } })).toMatchObject({ kind: 'submission' })

    const progress = await t.http().get(`${A}/assignments/${assignment.id}/progress`).set(teacher.auth)
    expect(progress.body).toMatchObject({ total: 1, counts: { submitted: 1, not_started: 0 } })

    const review = await t.http().post(`${A}/submissions/${sub.body.id}/review`).set(teacher.auth).send({ feedback: 'Lovely heading!' })
    expect(review.body).toMatchObject({ status: 'reviewed', feedback: 'Lovely heading!' })
    const mine = await t.http().get(`${A}/submissions/${sub.body.id}`).set(kid.auth)
    expect(mine.body).toMatchObject({ status: 'reviewed', version: { kind: 'submission' } })
  })

  test('outsiders get 404 for the assignment and the submission; a student cannot review or create', async () => {
    const { kid, assignment, cls } = await setup()
    const other = await school(t, 'otto')
    const outsider = await student(t, 'outsider', other.cls.joinCode)
    const project = await t.http().post(`${A}/assignments/${assignment.id}/start`).set(kid.auth)
    const sub = await t.http().post(`${A}/assignments/${assignment.id}/submissions`).set(kid.auth).send({ projectId: project.body.id })

    for (const who of [outsider, other.teacher]) {
      expect((await t.http().get(`${A}/assignments/${assignment.id}`).set(who.auth)).status).toBe(404)
      expect((await t.http().get(`${A}/submissions/${sub.body.id}`).set(who.auth)).status).toBe(404)
      expect((await t.http().post(`${A}/submissions/${sub.body.id}/review`).set(who.auth).send({ feedback: 'x' })).status).toBe(404)
      expect((await t.http().get(`${A}/assignments/${assignment.id}/progress`).set(who.auth)).status).toBe(404)
    }
    expect((await t.http().post(`${A}/submissions/${sub.body.id}/review`).set(kid.auth).send({ feedback: 'self review' })).status).toBe(403)
    expect((await t.http().post(`${A}/assignments`).set(kid.auth).send({ classId: cls.id, title: 'Mine now' })).status).toBe(403)
  })

  test('archiving (D4): hidden from learners who never started it; work, hand-ins and reviews stay; nothing is deleted', async () => {
    const { teacher, cls, kid: fresh, assignment } = await setup()
    const working = await student(t, 'working', cls.joinCode)
    const done = await student(t, 'done', cls.joinCode)
    const workProject = (await t.http().post(`${A}/assignments/${assignment.id}/start`).set(working.auth)).body
    const doneProject = (await t.http().post(`${A}/assignments/${assignment.id}/start`).set(done.auth)).body
    const sub = (await t.http().post(`${A}/assignments/${assignment.id}/submissions`).set(done.auth).send({ projectId: doneProject.id })).body
    await t.http().post(`${A}/submissions/${sub.id}/review`).set(teacher.auth).send({ feedback: 'Well done' })
    const personal = (await t.http().post(`${A}/projects`).set(fresh.auth).send({ name: 'Mine', type: 'programming', content: webContent('mine') })).body

    const archived = await t.http().patch(`${A}/assignments/${assignment.id}`).set(teacher.auth).send({ archived: true })
    expect(archived.status).toBe(200)
    expect(archived.body.archivedAt).toEqual(expect.any(String))

    // Never started: gone from the list, 404 to open, cannot start, cannot hand something in to it.
    expect((await t.http().get(`${A}/assignments`).set(fresh.auth)).body.items).toEqual([])
    expect((await t.http().get(`${A}/assignments`).query({ classId: cls.id }).set(fresh.auth)).body.items).toEqual([])
    expect((await t.http().get(`${A}/assignments/${assignment.id}`).set(fresh.auth)).status).toBe(404)
    expect((await t.http().post(`${A}/assignments/${assignment.id}/start`).set(fresh.auth)).status).toBe(404)
    expect((await t.http().post(`${A}/assignments/${assignment.id}/submissions`).set(fresh.auth).send({ projectId: personal.id })).status).toBe(404)
    expect((await t.http().post(`${A}/classes/${cls.id}/submissions`).set(fresh.auth).send({ projectId: personal.id })).status).toBe(201) // a normal class hand-in still works

    // Started: still listed (in progress), opens, continues the same project, can hand in.
    expect((await t.http().get(`${A}/assignments`).set(working.auth)).body.items.map((i: any) => [i.id, i.myStatus, !!i.archivedAt])).toEqual([[assignment.id, 'in_progress', true]])
    expect((await t.http().get(`${A}/assignments/${assignment.id}`).set(working.auth)).status).toBe(200)
    expect((await t.http().post(`${A}/assignments/${assignment.id}/start`).set(working.auth)).body.id).toBe(workProject.id)
    expect((await t.http().post(`${A}/assignments/${assignment.id}/submissions`).set(working.auth).send({ projectId: workProject.id })).status).toBe(201)

    // Handed in and reviewed: the hand-in and the review are still there.
    expect((await t.http().get(`${A}/assignments`).set(done.auth)).body.items.map((i: any) => i.myStatus)).toEqual(['reviewed'])
    expect((await t.http().get(`${A}/submissions/${sub.id}`).set(done.auth)).body).toMatchObject({ status: 'reviewed', feedback: 'Well done' })

    // The teacher still sees it (marked archived) and its hand-ins; nothing was deleted; un-archiving restores it.
    expect((await t.http().get(`${A}/assignments`).query({ classId: cls.id }).set(teacher.auth)).body.items.map((i: any) => [i.id, !!i.archivedAt])).toEqual([[assignment.id, true]])
    expect((await t.http().get(`${A}/assignments/${assignment.id}/progress`).set(teacher.auth)).body.counts).toMatchObject({ not_started: 1, submitted: 1, reviewed: 1 })
    expect(await t.prisma.assignment.count({ where: { id: assignment.id } })).toBe(1)
    expect(await t.prisma.submission.count({ where: { assignmentId: assignment.id } })).toBe(2)
    await t.http().patch(`${A}/assignments/${assignment.id}`).set(teacher.auth).send({ archived: false })
    expect((await t.http().get(`${A}/assignments`).set(fresh.auth)).body.items.map((i: any) => i.id)).toEqual([assignment.id])
  })

  test('only the class teacher archives or edits: a learner gets 403, another teacher and outsiders 404', async () => {
    const { kid, assignment } = await setup()
    const other = await school(t, 'otto')
    expect((await t.http().patch(`${A}/assignments/${assignment.id}`).set(kid.auth).send({ archived: true })).status).toBe(403)
    expect((await t.http().patch(`${A}/assignments/${assignment.id}`).set(other.teacher.auth).send({ archived: true })).status).toBe(404)
    expect((await t.http().patch(`${A}/assignments/${assignment.id}`).set(other.teacher.auth).send({ dueAt: new Date().toISOString() })).status).toBe(404)
    expect((await t.prisma.assignment.findUniqueOrThrow({ where: { id: assignment.id } })).archivedAt).toBeNull()
  })

  test('the teacher sets, changes and clears a due date', async () => {
    const { teacher, assignment } = await setup()
    const due = new Date(Date.now() + 3 * 86_400_000).toISOString()
    expect((await t.http().patch(`${A}/assignments/${assignment.id}`).set(teacher.auth).send({ dueAt: due, title: 'Renamed' })).body).toMatchObject({ dueAt: due, title: 'Renamed' })
    expect((await t.http().patch(`${A}/assignments/${assignment.id}`).set(teacher.auth).send({ dueAt: null })).body.dueAt).toBeNull()
  })

  test('a student cannot hand in someone else\'s project', async () => {
    const { assignment, cls } = await setup()
    const kid2 = await student(t, 'kid2', cls.joinCode)
    const other = await t.http().post(`${A}/projects`).set(kid2.auth).send({ name: 'Theirs', type: 'programming', content: webContent('theirs') })
    const thief = await student(t, 'thief', cls.joinCode)
    const r = await t.http().post(`${A}/assignments/${assignment.id}/submissions`).set(thief.auth).send({ projectId: other.body.id })
    expect(r.status).toBe(404)
    expect(await t.prisma.submission.count()).toBe(0)
  })
})

describe('progress', () => {
  test('a brand-new learner starts at real zero', async () => {
    const me = await register(t, 'newbie')
    const r = await t.http().get(`${A}/progress/me`).set(me.auth)
    expect(r.body).toMatchObject({ xp: 0, streak: 0, lessons: [], activityDays: [], achievements: [], challenges: { completed: 0, inProgress: 0 } })
  })

  test('XP is computed by the server, replays cannot farm it, and an idempotency key counts once', async () => {
    const me = await register(t, 'keza')
    const first = await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(me.auth).send({ correct: 2, total: 3 })
    expect(first.body).toMatchObject({ correct: 2, xp: 30, attempts: 1 }) // 20 + 2×5
    const better = await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(me.auth).send({ correct: 3, total: 3, reflection: 'I learned how labels work.' })
    expect(better.body).toMatchObject({ correct: 3, xp: 45, mastery: 'proficient' })
    const worse = await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(me.auth).send({ correct: 0, total: 3 })
    expect(worse.body.xp).toBe(45) // the best result is kept

    const key = randomUUID()
    const once = await t.http().put(`${A}/progress/lessons/AI-N-U2`).set(me.auth).set('Idempotency-Key', key).send({ correct: 1, total: 1 })
    const twice = await t.http().put(`${A}/progress/lessons/AI-N-U2`).set(me.auth).set('Idempotency-Key', key).send({ correct: 1, total: 1 })
    expect(twice.body).toEqual(once.body)
    expect(once.body.attempts).toBe(1)

    const summary = (await t.http().get(`${A}/progress/me`).set(me.auth)).body
    expect(summary.xp).toBe(45 + 25)
    expect(summary.achievements.map((a: any) => a.key)).toEqual(expect.arrayContaining(['firstLesson', 'perfectScore']))
    expect((await t.http().put(`${A}/progress/lessons/NOT-A-UNIT`).set(me.auth).send({ correct: 1, total: 1 })).status).toBe(422)
  })

  test('the streak follows real days; the streak badge is earned on day five and never invented', async () => {
    const me = await register(t, 'keza')
    for (const d of [4, 3, 2, 1]) await t.http().put(`${A}/progress/activity-days/${utcDay(d)}`).set(me.auth)
    let s = (await t.http().get(`${A}/progress/me`).set(me.auth)).body
    expect([s.streak, s.achievements.some((a: any) => a.key === 'streak')]).toEqual([4, false])
    await t.http().put(`${A}/progress/activity-days/${utcDay(0)}`).set(me.auth)
    s = (await t.http().get(`${A}/progress/me`).set(me.auth)).body
    expect([s.streak, s.achievements.some((a: any) => a.key === 'streak')]).toEqual([5, true])
    expect((await t.http().put(`${A}/progress/activity-days/${utcDay(-5)}`).set(me.auth)).status).toBe(422)
    expect((await t.http().put(`${A}/progress/activity-days/yesterday`).set(me.auth)).status).toBe(400)
  })

  test('progress is per user; a teacher sees only their own class', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const other = await school(t, 'otto')
    await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(kid.auth).send({ correct: 1, total: 1 })
    expect((await t.http().get(`${A}/progress/me`).set(other.teacher.auth)).body.xp).toBe(0)
    const mine = await t.http().get(`${A}/classes/${s.cls.id}/progress`).set(s.teacher.auth)
    expect(mine.body.items).toEqual([expect.objectContaining({ userId: kid.id, lessonsCompleted: 1 })])
    expect((await t.http().get(`${A}/classes/${s.cls.id}/progress`).set(other.teacher.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/classes/${s.cls.id}/progress`).set(kid.auth)).status).toBe(403)
  })

  test('the class view gives the facts for follow-up: last activity day, join date, status on active assignments', async () => {
    const s = await school(t)
    const quiet = await student(t, 'quiet', s.cls.joinCode)
    const busy = await student(t, 'busy', s.cls.joinCode)
    await t.http().put(`${A}/progress/activity-days/${utcDay(9)}`).set(busy.auth)
    await t.http().put(`${A}/progress/activity-days/${utcDay(2)}`).set(busy.auth)
    const active = (await t.http().post(`${A}/assignments`).set(s.teacher.auth).send({ classId: s.cls.id, title: 'Active', dueAt: new Date(Date.now() - 86_400_000).toISOString() })).body
    const old = (await t.http().post(`${A}/assignments`).set(s.teacher.auth).send({ classId: s.cls.id, title: 'Old' })).body
    await t.http().patch(`${A}/assignments/${old.id}`).set(s.teacher.auth).send({ archived: true })
    await t.http().post(`${A}/assignments/${active.id}/start`).set(busy.auth)

    const rows = (await t.http().get(`${A}/classes/${s.cls.id}/progress`).set(s.teacher.auth)).body.items
    const byId = Object.fromEntries(rows.map((r: any) => [r.userId, r]))
    expect(byId[quiet.id]).toMatchObject({ lastActiveDay: null, enrolledAt: expect.any(String), assignments: [{ assignmentId: active.id, status: 'not_started' }] })
    expect(byId[busy.id]).toMatchObject({ lastActiveDay: utcDay(2), assignments: [{ assignmentId: active.id, status: 'in_progress' }] })
    expect(rows.every((r: any) => r.assignments.every((a: any) => a.assignmentId !== old.id))).toBe(true) // archived work is not active work
  })
})

describe('class report (Phase 3.4)', () => {
  const done = () => new Date().toISOString()
  const put = (who: Account, area: string, id: string, body: object) => t.http().put(`${A}/challenges/progress/${area}/${id}`).set(who.auth).send(body)

  test('every learner\'s row equals their own GET /progress/me: total XP, XP by source, streak and badges', async () => {
    const s = await school(t)
    const keza = await student(t, 'keza', s.cls.joinCode)
    const amani = await student(t, 'amani', s.cls.joinCode)
    await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(keza.auth).send({ correct: 2, total: 3 }) // 30, marks today
    await put(keza, 'ai', 'teach-fruit', { attempts: 1, completedAt: done(), xpAwarded: 20 })
    await put(keza, 'iot', 'led-on', { attempts: 1, completedAt: done(), xpAwarded: 20 })
    await put(keza, 'robotics', 'drive-and-turn', { attempts: 2, completedAt: done(), xpAwarded: 20 })
    await put(keza, 'robotics', 'drive-and-turn', { attempts: 3, completedAt: done(), xpAwarded: 20 }) // the same completion again
    await put(keza, 'robotics', 'follow-line', { attempts: 4, xpAwarded: 50 }) // tried, not completed
    for (const d of [1, 2]) await t.http().put(`${A}/progress/activity-days/${utcDay(d)}`).set(keza.auth)

    const rows = (await t.http().get(`${A}/classes/${s.cls.id}/progress`).set(s.teacher.auth)).body
    expect(rows.generatedAt).toEqual(expect.any(String))
    const byId = Object.fromEntries(rows.items.map((r: any) => [r.userId, r]))
    for (const who of [keza, amani]) {
      const me = (await t.http().get(`${A}/progress/me`).set(who.auth)).body
      expect(byId[who.id]).toMatchObject({ xp: me.xp, xpBySource: me.xpBySource, streak: me.streak, badges: me.achievements.length })
    }
    expect(byId[keza.id]).toMatchObject({
      xp: 90, xpBySource: { lessons: 30, ai: 20, iot: 20, robotics: 20 }, xpFromLessons: 30, lessonsCompleted: 1,
      challengesCompleted: { ai: 1, iot: 1, robotics: 1 }, streak: 3,
    })
    expect(byId[keza.id].badges).toBeGreaterThan(0)
    expect(byId[amani.id]).toMatchObject({ xp: 0, xpBySource: { lessons: 0, ai: 0, iot: 0, robotics: 0 }, challengesCompleted: { ai: 0, iot: 0, robotics: 0 }, streak: 0, badges: 0, lessonsCompleted: 0, lastActiveDay: null })
  })

  test('class isolation: a teacher sees only the learners of the class asked for; others get 404, learners 403', async () => {
    const a = await school(t, 'tessa')
    const b = await school(t, 'otto')
    const inA = await student(t, 'ina', a.cls.joinCode)
    const inB = await student(t, 'inb', b.cls.joinCode)
    const both = await student(t, 'both', a.cls.joinCode)
    await t.http().post(`${A}/classes/join`).set(both.auth).send({ code: b.cls.joinCode })
    await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(inB.auth).send({ correct: 1, total: 1 })

    const ids = async (cls: string, who: Account) => (await t.http().get(`${A}/classes/${cls}/progress`).set(who.auth)).body.items.map((r: any) => r.userId).sort()
    expect(await ids(a.cls.id, a.teacher)).toEqual([inA.id, both.id].sort())
    expect(await ids(b.cls.id, b.teacher)).toEqual([inB.id, both.id].sort())
    for (const path of ['progress', 'challenge-progress']) {
      expect((await t.http().get(`${A}/classes/${a.cls.id}/${path}`).set(b.teacher.auth)).status).toBe(404)
      expect((await t.http().get(`${A}/classes/${a.cls.id}/${path}`).set(inA.auth)).status).toBe(403)
      expect((await t.http().get(`${A}/classes/${a.cls.id}/${path}`).set(inB.auth)).status).toBe(404)
    }
  })

  test('class challenge progress: guided challenges and this class\'s project work only — never personal projects; paged, not cut off', async () => {
    const s = await school(t)
    const kid = await student(t, 'kid', s.cls.joinCode)
    const assignment = (await t.http().post(`${A}/assignments`).set(s.teacher.auth).send({ classId: s.cls.id, title: 'Garden', projectType: 'programming' })).body
    const classProject = (await t.http().post(`${A}/assignments/${assignment.id}/start`).set(kid.auth)).body
    const personal = (await t.http().post(`${A}/projects`).set(kid.auth).send({ name: 'My diary', type: 'programming', content: webContent('diary') })).body
    await put(kid, 'ai', 'teach-fruit', { attempts: 1, completedAt: done(), xpAwarded: 20 })
    await put(kid, 'robotics', 'drive-and-turn', { attempts: 1 })
    await put(kid, 'project', 'water-plants', { projectId: classProject.id, attempts: 1 })
    await put(kid, 'project', 'secret-page', { projectId: personal.id, attempts: 1 })

    const all = (await t.http().get(`${A}/classes/${s.cls.id}/challenge-progress`).set(s.teacher.auth)).body
    expect(all.items.map((r: any) => `${r.area}|${r.challengeId}`).sort()).toEqual(['ai|teach-fruit', 'project|water-plants', 'robotics|drive-and-turn'])
    expect(all.items.every((r: any) => r.userId === kid.id)).toBe(true)
    expect(JSON.stringify(all)).not.toContain(personal.id)
    expect(all.nextCursor).toBeNull()

    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page: any = (await t.http().get(`${A}/classes/${s.cls.id}/challenge-progress`).query({ limit: 1, ...(cursor ? { cursor } : {}) }).set(s.teacher.auth)).body
      expect(page.items.length).toBeLessThanOrEqual(1)
      seen.push(...page.items.map((r: any) => r.challengeId))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen.sort()).toEqual(['drive-and-turn', 'teach-fruit', 'water-plants'])
  })
})

describe('challenges', () => {
  test('merging keeps the most attempts, the earliest completion and the best time; XP is capped and given once', async () => {
    const me = await register(t, 'keza')
    const early = new Date(Date.now() - 3_600_000).toISOString()
    const late = new Date().toISOString()
    const url = `${A}/challenges/progress/ai/teach-fruit`
    await t.http().put(url).set(me.auth).send({ attempts: 3, hintsShown: 1, completedAt: late, bestSeconds: 90, xpAwarded: 20 })
    const merged = await t.http().put(url).set(me.auth).send({ attempts: 2, hintsShown: 2, completedAt: early, bestSeconds: 60, xpAwarded: 500 })
    expect(merged.body).toMatchObject({ status: 'completed', attempts: 3, hintsShown: 2, firstCompletedAt: early, bestSeconds: 60, xpAwarded: 20 })
    const s = (await t.http().get(`${A}/progress/me`).set(me.auth)).body
    expect(s.xp).toBe(20)
    expect(s.achievements.map((a: any) => a.key)).toContain('aiExplorer')
  })

  test('no XP without a completion; unknown challenges and areas are refused', async () => {
    const me = await register(t, 'keza')
    const tried = await t.http().put(`${A}/challenges/progress/iot/led-on`).set(me.auth).send({ attempts: 1, xpAwarded: 20 })
    expect(tried.body).toMatchObject({ status: 'in_progress', xpAwarded: 0 })
    expect((await t.http().put(`${A}/challenges/progress/iot/no-such-challenge`).set(me.auth).send({ attempts: 1 })).status).toBe(422)
    expect((await t.http().put(`${A}/challenges/progress/space/led-on`).set(me.auth).send({ attempts: 1 })).status).toBe(400)
  })

  test('guided robotics challenges (Phase 3.3): XP capped by the catalog and given once; unknown ones refused', async () => {
    const me = await register(t, 'keza')
    const done = await t.http().put(`${A}/challenges/progress/robotics/drive-and-turn`).set(me.auth).send({ attempts: 1, completedAt: new Date().toISOString(), xpAwarded: 9999 })
    expect(done.body).toMatchObject({ status: 'completed', xpAwarded: 20 })
    await t.http().put(`${A}/challenges/progress/robotics/drive-and-turn`).set(me.auth).send({ attempts: 2, completedAt: new Date().toISOString(), xpAwarded: 20 })
    expect((await t.http().get(`${A}/progress/me`).set(me.auth)).body.xp).toBe(20)
    expect((await t.http().put(`${A}/challenges/progress/robotics/fly-to-the-moon`).set(me.auth).send({ attempts: 1 })).status).toBe(422)
  })

  test('XP parity (Phase 3.3): lessons + IoT + robotics on the server equal the client formula for the same records (70)', async () => {
    // The same records as frontend/src/tests/robotics-progress.test.ts "parity with the server": 2 of 3 on AI-N-U1 (30),
    // led-on (20), drive-and-turn (20); a robotics attempt without a completion and a project challenge add nothing.
    const me = await register(t, 'keza')
    const done = new Date().toISOString()
    await t.http().put(`${A}/progress/lessons/AI-N-U1`).set(me.auth).send({ correct: 2, total: 3 })
    await t.http().put(`${A}/challenges/progress/iot/led-on`).set(me.auth).send({ attempts: 1, completedAt: done, xpAwarded: 20 })
    await t.http().put(`${A}/challenges/progress/robotics/drive-and-turn`).set(me.auth).send({ attempts: 2, completedAt: done, xpAwarded: 20 })
    await t.http().put(`${A}/challenges/progress/robotics/follow-line`).set(me.auth).send({ attempts: 3, xpAwarded: 50 })
    const summary = (await t.http().get(`${A}/progress/me`).set(me.auth)).body
    expect(summary.xp).toBe(70)
    expect(summary.challenges).toEqual({ completed: 2, inProgress: 1 })
  })

  test('project challenges need a project the learner may edit; someone else\'s is 404', async () => {
    const me = await register(t, 'keza')
    const other = await register(t, 'amani')
    const theirs = await t.http().post(`${A}/projects`).set(other.auth).send({ name: 'Theirs', type: 'programming', content: webContent() })
    const mine = await t.http().post(`${A}/projects`).set(me.auth).send({ name: 'Mine', type: 'programming', content: webContent() })
    expect((await t.http().put(`${A}/challenges/progress/project/c1`).set(me.auth).send({ projectId: theirs.body.id, attempts: 1 })).status).toBe(404)
    expect((await t.http().put(`${A}/challenges/progress/project/c1`).set(me.auth).send({ projectId: mine.body.id, attempts: 1 })).status).toBe(200)
  })
})

describe('AI data', () => {
  const dataset = (rows = [{ weight: 120, fruit: 'apple' }]) => ({ name: 'Fruit', columns: [{ name: 'weight', kind: 'number' }, { name: 'fruit', kind: 'text' }], rows, label: 'fruit', features: ['weight'] })

  test('datasets and experiments are the owner\'s only: someone else gets 404 and cannot overwrite', async () => {
    const me = await register(t, 'keza')
    const other = await register(t, 'amani')
    expect((await t.http().put(`${A}/datasets/ds_fruit_000001`).set(me.auth).send(dataset())).status).toBe(200)
    expect((await t.http().get(`${A}/datasets/ds_fruit_000001`).set(me.auth)).body).toMatchObject({ name: 'Fruit', rows: [{ weight: 120, fruit: 'apple' }] })
    expect((await t.http().get(`${A}/datasets/ds_fruit_000001`).set(other.auth)).status).toBe(404)
    expect((await t.http().put(`${A}/datasets/ds_fruit_000001`).set(other.auth).send(dataset([]))).status).toBe(404)
    expect((await t.http().delete(`${A}/datasets/ds_fruit_000001`).set(other.auth)).status).toBe(404)
    expect((await t.http().get(`${A}/datasets`).set(other.auth)).body.items).toEqual([])

    const exp = { name: 'Try 1', dataset: dataset(), blocks: { blocks: [] }, modelType: 'knn', accuracy: 0.8 }
    expect((await t.http().put(`${A}/experiments/exp_fruit_00001`).set(me.auth).send(exp)).status).toBe(200)
    expect((await t.http().put(`${A}/experiments/exp_fruit_00001`).set(other.auth).send(exp)).status).toBe(404)
    expect((await t.http().get(`${A}/experiments`).set(me.auth)).body.items).toEqual([expect.objectContaining({ name: 'Try 1', accuracy: 0.8 })])
  })

  test('a stale dataset save is refused over REST, never silently overwriting', async () => {
    const me = await register(t, 'keza')
    const first = await t.http().put(`${A}/datasets/ds_fruit_000002`).set(me.auth).send(dataset())
    await t.http().put(`${A}/datasets/ds_fruit_000002`).set(me.auth).set('If-Match', `"${first.body.revision}"`).send(dataset([{ weight: 150, fruit: 'pear' }]))
    const stale = await t.http().put(`${A}/datasets/ds_fruit_000002`).set(me.auth).set('If-Match', `"${first.body.revision}"`).send(dataset([{ weight: 90, fruit: 'plum' }]))
    expect(stale.status).toBe(409)
    expect((await t.http().get(`${A}/datasets/ds_fruit_000002`).set(me.auth)).body.rows).toEqual([{ weight: 150, fruit: 'pear' }])
  })

  test('invalid datasets are refused with 422', async () => {
    const me = await register(t, 'keza')
    expect((await t.http().put(`${A}/datasets/ds_bad_0000001`).set(me.auth).send({ ...dataset(), name: '' })).status).toBe(422)
    expect((await t.http().put(`${A}/datasets/ds_bad_0000001`).set(me.auth).send({ ...dataset(), columns: [{ name: 'x', kind: 'image' }] })).status).toBe(422)
  })
})
