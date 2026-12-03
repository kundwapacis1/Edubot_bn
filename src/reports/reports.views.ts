// Phase 5.4 report views (WP-3 class comparison, WP-4 learner reports, WP-5 teacher activity; plan §6, §9). Built on
// the accepted WP-1 core: every view first resolves the caller's scope with ReportsService.resolveScope (authorization
// BEFORE any data is read), then reads only that scope's classes with a fixed number of grouped queries per page —
// never one query per class, learner or teacher. Figures come from the WP-1 rules (classifyPeople, countPopulation,
// assignmentRates, attributeHandIns, rate); nothing here is a second definition.
//
//   • Class comparison: admins (organization), teachers (own classes), platform oversight (aggregate rows: class
//     names and counts only — no people). Ordered by class name, then id (never by a metric: no rankings).
//   • Learner reports: admins and teachers only; platform oversight 403 (assertIdentifiable). Teachers: learners of
//     their own classes, classified by those enrollments only, with no whole-learner totals (T5.4-6).
//   • Teacher activity: admins get rows; platform oversight gets the three totals only (T5.4-5); teachers 403.
import { Injectable } from '@nestjs/common'
import { createHash } from 'node:crypto'
import type { CurrentUser } from '../common/auth'
import { badRequest, forbidden, notFound } from '../common/errors'
import { clampLimit, Cursors } from '../common/util'
import { qualifiesAsLearner } from '../common/lifecycle'
import { loadConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { assignmentStatuses, type AssignmentStatus } from '../assignments/statuses'
import { STREAK_WINDOW_DAYS, streakOf, xpBySource } from '../progress/progress.module'
import { LIMITATIONS, RATE_BASIS, assignmentRates, classifyPeople, countPopulation, type BasedRate, type Classification, type EnrollmentFact, type LimitationKey, type PopulationCounts } from './reports.metrics'
import { ReportsService, type ReportScope, type ScopeKind, type UnavailableMetric } from './reports.service'
import type { ReportPeriod } from './reports.timezone'
import { ROW_NOTES, groupBy, handInsPerClass, matchesLearnerStatus, type LearnerStatusFilter } from './reports.rows'
import type { ScopeFilters } from './reports.dto'

const notes = (keys: LimitationKey[]) => keys.map((k) => LIMITATIONS[k])
const periodView = (p: ReportPeriod) => ({ from: p.from, to: p.to, timeZone: p.timeZone })
const inPeriod = (p: ReportPeriod) => ({ gte: p.startUtc, lt: p.endUtc })

export interface ReportHeader {
  scope: ScopeKind
  period: { from: string; to: string; timeZone: string }
  generatedAt: string
  limitations: string[]
  unavailable: UnavailableMetric[]
}

// ── WP-3 class comparison ───────────────────────────────────────────────────────────────────────────────────────────

export interface ClassRow {
  classId: string
  name: string
  grade: string | null
  archived: boolean
  archivedAt: string | null
  /** Classified by the enrollments in THIS class (the WP-1 rule applied to one class): distinct people. */
  learners: PopulationCounts
  teachers: number
  assignments: { created: number; createdActive: number; createdArchived: number; active: number }
  /** Hand-in events in the period: attributed to this class, or class ambiguous (also counted in the other classes). */
  handIns: { attributed: number; classAmbiguous: number }
  reviewedSubmissions: number
  /** null for an archived class (an active statistic, D5.4-8); a zero denominator gives `value: null`. */
  completionRate: BasedRate | null
  handInRate: BasedRate | null
  /** Always null: activity days are not tied to a class (see `unavailable`). */
  participation: null
  unavailable: UnavailableMetric[]
}

export interface ClassReport extends ReportHeader {
  filters: { classId: string | null; teacherId: string | null; archived: 'include' | 'exclude'; status: 'active' | 'archived' | 'all' }
  items: ClassRow[]
  nextCursor: string | null
}

// ── WP-4 learner reports ────────────────────────────────────────────────────────────────────────────────────────────

export interface LearnerProgressTotals {
  lessonsCompleted: number
  xp: number
  xpBySource: { lessons: number; ai: number; iot: number; robotics: number }
  challengesCompleted: { ai: number; iot: number; robotics: number }
  badges: number
  streak: number
  lastActiveDay: string | null
}

export interface LearnerClassPlace { classId: string; name: string; archived: boolean; enrolledAt: string; leftAt: string | null }

export interface LearnerRow {
  userId: string
  displayName: string
  username: string | null
  classification: Classification
  classes: LearnerClassPlace[]
  /** (learner, non-archived assignment) pairs in the learner's active classes in scope: counts, never a score. */
  assignments: { eligible: number; handedIn: number }
  /** Hand-in events (submission versions) in the period of projects handed in to the scope's classes only. */
  handInsInPeriod: number
  /** Hand-in events in the period of projects also handed in to a class outside the scope: not attributable to it. */
  handInsClassAmbiguous: number
  /** Admin scope: current totals. Teacher scope: null (see `unavailable`). */
  progress: LearnerProgressTotals | null
}

export interface LearnerReport extends ReportHeader {
  filters: { classId: string | null; teacherId: string | null; archived: 'include' | 'exclude'; status: LearnerStatusFilter }
  items: LearnerRow[]
  nextCursor: string | null
}

export interface LearnerDetail extends ReportHeader {
  learner: { userId: string; displayName: string; username: string | null; classification: Classification }
  classes: LearnerClassPlace[]
  assignments: { assignmentId: string; title: string; classId: string; className: string; status: AssignmentStatus }[]
  handIns: { at: string; projectName: string; classId: string | null; className: string | null; classAmbiguous: boolean; assignmentTitle: string | null }[]
  handInsTruncated: boolean
  /** Hand-ins as currently recorded (a later hand-in replaces the earlier review: reviewHistory). */
  submissions: { classId: string; className: string; assignmentTitle: string | null; status: 'submitted' | 'reviewed'; submittedAt: string; reviewedAt: string | null }[]
  progress: LearnerProgressTotals | null
}

// ── WP-5 teacher activity ───────────────────────────────────────────────────────────────────────────────────────────

export interface TeacherTotals { teachers: number; assignmentsCreated: number; recordedReviews: number }
export interface TeacherRow {
  userId: string
  displayName: string
  username: string | null
  organizationRole: 'teacher' | 'admin' | 'student' | null
  classes: { active: number; archived: number }
  assignmentsCreated: number
  recordedReviews: number
}
/** Admins: totals and rows. Platform oversight: totals only — `items` and `nextCursor` are absent (T5.4-5). */
export interface TeacherReport extends ReportHeader {
  totals: TeacherTotals
  items?: TeacherRow[]
  nextCursor?: string | null
}

type Keyset = { n: string; i: string } | null

@Injectable()
export class ReportViewsService {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly prisma: PrismaService, private readonly core: ReportsService) {}

  // ── paging (T5.4-4): a keyset on (name, id), bound to the caller, the scope and the report's filters ────────────

  private pageKey(scope: ReportScope, ...parts: string[]) {
    return createHash('sha256').update(JSON.stringify([scope.key, ...parts])).digest('hex').slice(0, 24)
  }

  private after(me: CurrentUser, key: string, cursor: string | undefined): Keyset {
    const raw = this.cursors.require(me.id, cursor)
    if (raw === undefined) return null
    const parsed = (() => { try { return JSON.parse(raw) as { s?: unknown; n?: unknown; i?: unknown } } catch { return null } })()
    if (!parsed || parsed.s !== key || typeof parsed.n !== 'string' || typeof parsed.i !== 'string') throw badRequest('That page link is not valid.')
    return { n: parsed.n, i: parsed.i }
  }

  private next(me: CurrentUser, key: string, more: boolean, last: { n: string; i: string } | undefined): string | null {
    return more && last ? this.cursors.encode(me.id, JSON.stringify({ s: key, n: last.n, i: last.i })) : null
  }

  private async scoped(me: CurrentUser, organizationId: string, q: ScopeFilters & { from: unknown; to: unknown }) {
    const filters = { classId: q.classId ?? null, teacherId: q.teacherId ?? null, archived: q.archived ?? 'include' } as const
    const scope = await this.core.resolveScope(me, organizationId, { classId: q.classId, teacherId: q.teacherId, archived: q.archived })
    return { scope, filters }
  }

  // ── WP-3 ────────────────────────────────────────────────────────────────────────────────────────────────────────

  async classes(me: CurrentUser, organizationId: string, q: ScopeFilters & { from: unknown; to: unknown; status?: 'active' | 'archived' | 'all'; cursor?: string; limit?: unknown }): Promise<ClassReport> {
    const { scope, filters } = await this.scoped(me, organizationId, q)
    const period = this.core.period(scope, q.from, q.to)
    const status = q.status ?? 'all'
    const take = clampLimit(q.limit, 50, 200)
    const key = this.pageKey(scope, 'classes', status)
    const after = this.after(me, key, q.cursor)
    const ids = scope.classes.filter((c) => status === 'all' || (status === 'archived') === c.archived).map((c) => c.id)
    const rows = ids.length
      ? await this.prisma.classRoom.findMany({
        where: { id: { in: ids }, ...(after ? { OR: [{ name: { gt: after.n } }, { name: after.n, id: { gt: after.i } }] } : {}) },
        select: { id: true, name: true, grade: true, archivedAt: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: take + 1,
      })
      : []
    const page = rows.slice(0, take)
    const last = page[page.length - 1]
    return {
      scope: scope.kind,
      period: periodView(period),
      generatedAt: new Date().toISOString(),
      filters: { ...filters, status },
      items: await this.classFigures(scope, period, page),
      nextCursor: this.next(me, key, rows.length > take, last && { n: last.name, i: last.id }),
      unavailable: [{ metric: 'participation', reason: ROW_NOTES.participationPerClass }],
      limitations: [...notes(['reviewHistory', 'activityPerClass', 'rateOverlap', 'enrollmentHistory']), ROW_NOTES.archivedClassRates],
    }
  }

  /** The figures of a page of classes: a fixed number of grouped queries for the whole page. */
  private async classFigures(scope: ReportScope, period: ReportPeriod, classes: { id: string; name: string; grade: string | null; archivedAt: Date | null }[]): Promise<ClassRow[]> {
    const ids = classes.map((c) => c.id)
    if (!ids.length) return []
    const activeIds = classes.filter((c) => !c.archivedAt).map((c) => c.id)
    const archived = new Set(classes.filter((c) => c.archivedAt).map((c) => c.id))
    const [enrollments, teachers, created, reviewed, scopeSubs, activeAssignments] = await Promise.all([
      this.prisma.enrollment.findMany({ where: { classId: { in: ids } }, select: { userId: true, classId: true, leftAt: true, user: { select: { role: true, memberships: { where: { organizationId: scope.organizationId }, select: { role: true } } } } } }),
      this.prisma.classTeacher.groupBy({ by: ['classId'], where: { classId: { in: ids } }, _count: { _all: true } }),
      this.prisma.assignment.findMany({ where: { classId: { in: ids }, createdAt: inPeriod(period) }, select: { classId: true, archivedAt: true } }),
      this.prisma.submission.groupBy({ by: ['classId'], where: { classId: { in: ids }, status: 'reviewed', reviewedAt: inPeriod(period) }, _count: { _all: true } }),
      this.prisma.submission.findMany({ where: { classId: { in: ids } }, select: { projectId: true }, distinct: ['projectId'] }),
      activeIds.length ? this.prisma.assignment.findMany({ where: { classId: { in: activeIds }, archivedAt: null }, select: { id: true, classId: true } }) : [],
    ])
    const projectIds = scopeSubs.map((s) => s.projectId)
    const [allSubs, versions] = projectIds.length
      ? await Promise.all([
        this.prisma.submission.findMany({ where: { projectId: { in: projectIds } }, select: { projectId: true, classId: true } }),
        this.prisma.projectVersion.findMany({ where: { projectId: { in: projectIds }, kind: 'submission', createdAt: inPeriod(period) }, select: { projectId: true } }),
      ])
      : [[], []]
    const classesOf = new Map<string, Set<string>>()
    for (const s of allSubs) (classesOf.get(s.projectId) ?? classesOf.set(s.projectId, new Set()).get(s.projectId)!).add(s.classId)
    const handIns = handInsPerClass(versions.map((v) => v.projectId), classesOf, ids)

    const facts: EnrollmentFact[] = enrollments.map((e) => ({ userId: e.userId, classId: e.classId, active: e.leftAt === null, orgRole: e.user.memberships[0]?.role ?? null, accountRole: e.user.role }))
    const factsOf = groupBy(facts, (f) => f.classId)
    const places = facts.filter((f) => f.active && !archived.has(f.classId) && qualifiesAsLearner(f.orgRole, f.accountRole)).map((f) => ({ userId: f.userId, classId: f.classId }))
    const statuses = await assignmentStatuses(this.prisma, [...new Set(places.map((p) => p.userId))], activeAssignments.map((a) => a.id))
    const placesOf = groupBy(places, (p) => p.classId)
    const assignmentsOf = groupBy(activeAssignments, (a) => a.classId)
    const createdOf = groupBy(created, (a) => a.classId)
    const teachersOf = new Map(teachers.map((t) => [t.classId, t._count._all]))
    const reviewedOf = new Map(reviewed.map((r) => [r.classId, r._count._all]))

    return classes.map((c) => {
      const isArchived = !!c.archivedAt
      const made = createdOf.get(c.id) ?? []
      const rates = isArchived ? null : assignmentRates(placesOf.get(c.id) ?? [], assignmentsOf.get(c.id) ?? [], statuses)
      return {
        classId: c.id,
        name: c.name,
        grade: c.grade,
        archived: isArchived,
        archivedAt: c.archivedAt?.toISOString() ?? null,
        learners: countPopulation(classifyPeople(factsOf.get(c.id) ?? [])),
        teachers: teachersOf.get(c.id) ?? 0,
        assignments: { created: made.length, createdActive: made.filter((a) => !a.archivedAt).length, createdArchived: made.filter((a) => !!a.archivedAt).length, active: (assignmentsOf.get(c.id) ?? []).length },
        handIns: handIns.get(c.id) ?? { attributed: 0, classAmbiguous: 0 },
        reviewedSubmissions: reviewedOf.get(c.id) ?? 0,
        completionRate: rates && { ...rates.completion, basis: RATE_BASIS.assignment },
        handInRate: rates && { ...rates.handIn, basis: RATE_BASIS.assignment },
        participation: null,
        unavailable: isArchived ? [{ metric: 'completionRate', reason: ROW_NOTES.archivedClassRates }, { metric: 'handInRate', reason: ROW_NOTES.archivedClassRates }] : [],
      }
    })
  }

  // ── WP-4 ────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** `maxPage` is for the CSV export only (internal paging; WP-8): the public endpoint stays at most 200 rows a page. */
  async learners(me: CurrentUser, organizationId: string, q: ScopeFilters & { from: unknown; to: unknown; status?: LearnerStatusFilter; cursor?: string; limit?: unknown }, maxPage = 200): Promise<LearnerReport> {
    const { scope, filters } = await this.scoped(me, organizationId, q)
    this.core.assertIdentifiable(scope)
    const period = this.core.period(scope, q.from, q.to)
    const status = q.status ?? 'all'
    const take = clampLimit(q.limit, 50, maxPage)
    const key = this.pageKey(scope, 'learners', status)
    const after = this.after(me, key, q.cursor)
    const pop = await this.core.population(scope)
    const ids = [...pop.classification].filter(([, c]) => matchesLearnerStatus(status, c)).map(([id]) => id)
    const users = ids.length
      ? await this.prisma.user.findMany({
        where: { id: { in: ids }, ...(after ? { OR: [{ displayName: { gt: after.n } }, { displayName: after.n, id: { gt: after.i } }] } : {}) },
        select: { id: true, displayName: true, username: true },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
        take: take + 1,
      })
      : []
    const page = users.slice(0, take)
    const last = page[page.length - 1]
    const pageIds = page.map((u) => u.id)
    const classIds = scope.classes.map((c) => c.id)
    const activeClassIds = scope.classes.filter((c) => !c.archived).map((c) => c.id)
    const withProgress = scope.kind === 'organization'
    const [places, activeAssignments, subs, progress] = pageIds.length
      ? await Promise.all([
        this.placesOf(pageIds, classIds),
        activeClassIds.length ? this.prisma.assignment.findMany({ where: { classId: { in: activeClassIds }, archivedAt: null }, select: { id: true, classId: true } }) : [],
        this.prisma.submission.findMany({ where: { ownerId: { in: pageIds }, classId: { in: classIds } }, select: { ownerId: true, projectId: true } }),
        withProgress ? this.progressOf(pageIds) : new Map<string, LearnerProgressTotals>(),
      ])
      : [new Map<string, LearnerClassPlace[]>(), [], [], new Map<string, LearnerProgressTotals>()]
    const projectOwner = new Map(subs.map((s) => [s.projectId, s.ownerId]))
    const projectIds = [...projectOwner.keys()]
    // Statuses do not depend on the hand-in queries: all three run together (WP-8 R3).
    const [versions, projectSubs, statuses] = await Promise.all([
      projectIds.length ? this.prisma.projectVersion.findMany({ where: { projectId: { in: projectIds }, kind: 'submission', createdAt: inPeriod(period) }, select: { projectId: true } }) : [],
      projectIds.length ? this.prisma.submission.findMany({ where: { projectId: { in: projectIds } }, select: { projectId: true, classId: true } }) : [],
      assignmentStatuses(this.prisma, pageIds, activeAssignments.map((a) => a.id)),
    ])
    // A version of a project that was also handed in to a class OUTSIDE the scope cannot be attributed to the scope
    // (it may be the hand-in to that other class): it is counted as class ambiguous, never as a hand-in in scope
    // (T5.4-2, T5.4-6; Phase 5.4 completion remediation R1).
    const inScope = new Set(classIds)
    const leavesScope = new Set(projectSubs.filter((s) => !inScope.has(s.classId)).map((s) => s.projectId))
    const handInsOf = new Map<string, { inScope: number; classAmbiguous: number }>()
    for (const v of versions) {
      const o = projectOwner.get(v.projectId)!
      const row = handInsOf.get(o) ?? handInsOf.set(o, { inScope: 0, classAmbiguous: 0 }).get(o)!
      if (leavesScope.has(v.projectId)) row.classAmbiguous++
      else row.inScope++
    }
    const onPage = new Set(pageIds)
    const eligiblePlaces = pop.activePlaces.filter((p) => onPage.has(p.userId))
    const assignmentsOf = groupBy(activeAssignments, (a) => a.classId)

    return {
      scope: scope.kind,
      period: periodView(period),
      generatedAt: new Date().toISOString(),
      filters: { ...filters, status },
      items: page.map((u) => {
        let eligible = 0
        let handedIn = 0
        for (const p of eligiblePlaces) {
          if (p.userId !== u.id) continue
          for (const a of assignmentsOf.get(p.classId) ?? []) {
            eligible++
            const s = statuses.get(`${u.id}|${a.id}`)
            if (s === 'submitted' || s === 'reviewed') handedIn++
          }
        }
        return {
          userId: u.id,
          displayName: u.displayName,
          username: u.username,
          classification: pop.classification.get(u.id)!,
          classes: places.get(u.id) ?? [],
          assignments: { eligible, handedIn },
          handInsInPeriod: handInsOf.get(u.id)?.inScope ?? 0,
          handInsClassAmbiguous: handInsOf.get(u.id)?.classAmbiguous ?? 0,
          progress: withProgress ? progress.get(u.id) ?? null : null,
        }
      }),
      nextCursor: this.next(me, key, users.length > take, last && { n: last.displayName, i: last.id }),
      unavailable: this.learnerUnavailable(scope),
      limitations: this.learnerLimitations(scope),
    }
  }

  async learner(me: CurrentUser, organizationId: string, userId: string, q: { from: unknown; to: unknown }): Promise<LearnerDetail> {
    const scope = await this.core.resolveScope(me, organizationId)
    this.core.assertIdentifiable(scope)
    const period = this.core.period(scope, q.from, q.to)
    const pop = await this.core.population(scope)
    const classification = pop.classification.get(userId)
    // Not in the caller's scope (another teacher's learner, another organization, unknown): not found.
    if (!classification) throw notFound('That learner')
    const classIds = scope.classes.map((c) => c.id)
    const nameOf = new Map<string, string>()
    const withProgress = scope.kind === 'organization'
    const myPlaces = pop.activePlaces.filter((p) => p.userId === userId)
    const [user, places, classRows, activeAssignments, subs, progress] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, displayName: true, username: true } }),
      this.placesOf([userId], classIds),
      this.prisma.classRoom.findMany({ where: { id: { in: classIds } }, select: { id: true, name: true } }),
      myPlaces.length ? this.prisma.assignment.findMany({ where: { classId: { in: myPlaces.map((p) => p.classId) }, archivedAt: null }, select: { id: true, classId: true, title: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }) : [],
      this.prisma.submission.findMany({ where: { ownerId: userId, classId: { in: classIds } }, select: { classId: true, projectId: true, status: true, submittedAt: true, reviewedAt: true, assignment: { select: { title: true } }, project: { select: { name: true } } }, orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }] }),
      withProgress ? this.progressOf([userId]) : new Map<string, LearnerProgressTotals>(),
    ])
    for (const c of classRows) nameOf.set(c.id, c.name)
    const projectIds = [...new Set(subs.map((s) => s.projectId))]
    const [allSubs, versions] = projectIds.length
      ? await Promise.all([
        this.prisma.submission.findMany({ where: { projectId: { in: projectIds } }, select: { projectId: true, classId: true } }),
        this.prisma.projectVersion.findMany({ where: { projectId: { in: projectIds }, kind: 'submission', createdAt: inPeriod(period) }, select: { projectId: true, createdAt: true }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 501 }),
      ])
      : [[], []]
    const classesOf = groupBy(allSubs, (s) => s.projectId)
    const subOf = new Map(subs.map((s) => [s.projectId, s]))
    const statuses = await assignmentStatuses(this.prisma, [userId], activeAssignments.map((a) => a.id))
    return {
      scope: scope.kind,
      period: periodView(period),
      generatedAt: new Date().toISOString(),
      learner: { userId: user.id, displayName: user.displayName, username: user.username, classification },
      classes: places.get(userId) ?? [],
      assignments: activeAssignments.map((a) => ({ assignmentId: a.id, title: a.title, classId: a.classId, className: nameOf.get(a.classId) ?? '', status: statuses.get(`${userId}|${a.id}`) ?? 'not_started' })),
      handIns: versions.slice(0, 500).map((v) => {
        const cls = new Set((classesOf.get(v.projectId) ?? []).map((s) => s.classId))
        const ambiguous = cls.size !== 1
        const only = ambiguous ? null : [...cls][0]
        const sub = subOf.get(v.projectId)
        return { at: v.createdAt.toISOString(), projectName: sub?.project.name ?? 'Project', classId: only, className: only ? nameOf.get(only) ?? null : null, classAmbiguous: ambiguous, assignmentTitle: ambiguous ? null : sub?.assignment?.title ?? null }
      }),
      handInsTruncated: versions.length > 500,
      submissions: subs.map((s) => ({ classId: s.classId, className: nameOf.get(s.classId) ?? '', assignmentTitle: s.assignment?.title ?? null, status: s.status, submittedAt: s.submittedAt.toISOString(), reviewedAt: s.reviewedAt?.toISOString() ?? null })),
      progress: withProgress ? progress.get(userId) ?? null : null,
      unavailable: this.learnerUnavailable(scope),
      limitations: [...this.learnerLimitations(scope), ...(versions.length > 500 ? [ROW_NOTES.handInHistoryCap] : [])],
    }
  }

  private learnerUnavailable(scope: ReportScope): UnavailableMetric[] {
    const out: UnavailableMetric[] = (['lessonCompletionsInPeriod', 'xpInPeriod', 'pastStreaks'] as const).map((k) => ({ metric: k, reason: LIMITATIONS[k] }))
    if (scope.kind !== 'organization') out.unshift({ metric: 'progress', reason: ROW_NOTES.teacherScopeTotals })
    return out
  }

  private learnerLimitations(scope: ReportScope): string[] {
    return [...notes(['reviewHistory', 'enrollmentHistory']), scope.kind === 'organization' ? ROW_NOTES.progressCurrent : ROW_NOTES.teacherScopeTotals]
  }

  /** Each person's enrollments in the given classes (one query). */
  private async placesOf(userIds: string[], classIds: string[]): Promise<Map<string, LearnerClassPlace[]>> {
    if (!userIds.length || !classIds.length) return new Map()
    const rows = await this.prisma.enrollment.findMany({
      where: { userId: { in: userIds }, classId: { in: classIds } },
      select: { userId: true, classId: true, createdAt: true, leftAt: true, classroom: { select: { name: true, archivedAt: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    const out = new Map<string, LearnerClassPlace[]>()
    for (const r of rows) (out.get(r.userId) ?? out.set(r.userId, []).get(r.userId)!).push({ classId: r.classId, name: r.classroom.name, archived: !!r.classroom.archivedAt, enrolledAt: r.createdAt.toISOString(), leftAt: r.leftAt?.toISOString() ?? null })
    return out
  }

  /**
   * Current whole-learner totals (admin scope only; plan §6), with the same formulas as GET /progress/me and the class
   * report (xpBySource, streakOf): five grouped queries for any number of learners.
   */
  private async progressOf(userIds: string[]): Promise<Map<string, LearnerProgressTotals>> {
    const since = new Date(Date.now() - STREAK_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)
    // Activity days: ONE grouped statement per page — each learner's days in the streak window (as an array) and their
    // latest day overall — instead of one row per day plus a second query (WP-8 benchmark remediation R3: the same
    // rows and the same formulas, streakOf and max(day); only the transport changed).
    const [lessons, challengeXp, completed, badges, dayRows, users] = await Promise.all([
      this.prisma.lessonProgress.groupBy({ by: ['userId'], where: { userId: { in: userIds } }, _count: { _all: true }, _sum: { xp: true } }),
      this.prisma.challengeProgress.groupBy({ by: ['userId', 'area'], where: { userId: { in: userIds } }, _sum: { xpAwarded: true } }),
      this.prisma.challengeProgress.groupBy({ by: ['userId', 'area'], where: { userId: { in: userIds }, area: { in: ['ai', 'iot', 'robotics'] }, firstCompletedAt: { not: null } }, _count: { _all: true } }),
      this.prisma.userAchievement.groupBy({ by: ['userId'], where: { userId: { in: userIds } }, _count: { _all: true } }),
      this.prisma.$queryRaw<{ userId: string; days: string[] | null; last: string | null }[]>`
        SELECT "userId", array_agg("day") FILTER (WHERE "day" >= ${since}) AS "days", max("day") AS "last"
        FROM "ActivityDay" WHERE "userId" = ANY(${userIds}::text[]) GROUP BY "userId"`,
      this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, timeZone: true } }),
    ])
    const lessonOf = new Map(lessons.map((l) => [l.userId, l]))
    const xpOf = groupBy(challengeXp, (c) => c.userId)
    const doneOf = groupBy(completed, (c) => c.userId)
    const badgesOf = new Map(badges.map((b) => [b.userId, b._count._all]))
    const daysOf = new Map(dayRows.map((d) => [d.userId, d.days ?? []]))
    const lastOf = new Map(dayRows.map((d) => [d.userId, d.last]))
    const tzOf = new Map(users.map((u) => [u.id, u.timeZone]))
    const out = new Map<string, LearnerProgressTotals>()
    for (const id of userIds) {
      const lessonXp = lessonOf.get(id)?._sum.xp ?? 0
      const xp = xpBySource(lessonXp, (xpOf.get(id) ?? []).map((c) => ({ area: c.area, xpAwarded: c._sum.xpAwarded ?? 0 })))
      const done = Object.fromEntries((doneOf.get(id) ?? []).map((c) => [c.area, c._count._all]))
      out.set(id, {
        lessonsCompleted: lessonOf.get(id)?._count._all ?? 0,
        xp: xp.total,
        xpBySource: xp.sources,
        challengesCompleted: { ai: done.ai ?? 0, iot: done.iot ?? 0, robotics: done.robotics ?? 0 },
        badges: badgesOf.get(id) ?? 0,
        streak: streakOf(daysOf.get(id) ?? [], localToday(tzOf.get(id) ?? null)),
        lastActiveDay: lastOf.get(id) ?? null,
      })
    }
    return out
  }

  // ── WP-5 ────────────────────────────────────────────────────────────────────────────────────────────────────────

  async teachers(me: CurrentUser, organizationId: string, q: { from: unknown; to: unknown; cursor?: string; limit?: unknown }): Promise<TeacherReport> {
    const scope = await this.core.resolveScope(me, organizationId)
    if (scope.kind === 'teacher') throw forbidden('Teacher activity is available to organization admins only.')
    const period = this.core.period(scope, q.from, q.to)
    const classIds = scope.classes.map((c) => c.id)
    const teacherIds = classIds.length ? (await this.prisma.classTeacher.findMany({ where: { classId: { in: classIds } }, select: { userId: true }, distinct: ['userId'] })).map((t) => t.userId) : []
    const [assignmentsCreated, recordedReviews] = classIds.length
      ? await Promise.all([
        this.prisma.assignment.count({ where: { classId: { in: classIds }, createdAt: inPeriod(period) } }),
        this.prisma.submission.count({ where: { classId: { in: classIds }, status: 'reviewed', reviewedAt: inPeriod(period) } }),
      ])
      : [0, 0]
    const header = {
      scope: scope.kind,
      period: periodView(period),
      generatedAt: new Date().toISOString(),
      totals: { teachers: teacherIds.length, assignmentsCreated, recordedReviews },
      unavailable: [] as UnavailableMetric[],
      limitations: [...notes(['teacherActivity', 'reviewHistory']), ROW_NOTES.teacherRows],
    }
    // Platform oversight: the three organization totals only — no rows, no names, no ids (T5.4-5).
    if (scope.kind === 'aggregate') return header

    const take = clampLimit(q.limit, 50, 200)
    const key = this.pageKey(scope, 'teachers')
    const after = this.after(me, key, q.cursor)
    const users = teacherIds.length
      ? await this.prisma.user.findMany({
        where: { id: { in: teacherIds }, ...(after ? { OR: [{ displayName: { gt: after.n } }, { displayName: after.n, id: { gt: after.i } }] } : {}) },
        select: { id: true, displayName: true, username: true, memberships: { where: { organizationId }, select: { role: true } } },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
        take: take + 1,
      })
      : []
    const page = users.slice(0, take)
    const last = page[page.length - 1]
    const pageIds = page.map((u) => u.id)
    const [teaching, made, reviews] = pageIds.length
      ? await Promise.all([
        this.prisma.classTeacher.findMany({ where: { userId: { in: pageIds }, classId: { in: classIds } }, select: { userId: true, classroom: { select: { archivedAt: true } } } }),
        this.prisma.assignment.groupBy({ by: ['createdById'], where: { createdById: { in: pageIds }, classId: { in: classIds }, createdAt: inPeriod(period) }, _count: { _all: true } }),
        this.prisma.submission.groupBy({ by: ['reviewedById'], where: { reviewedById: { in: pageIds }, classId: { in: classIds }, status: 'reviewed', reviewedAt: inPeriod(period) }, _count: { _all: true } }),
      ])
      : [[], [], []]
    const teachingOf = groupBy(teaching, (t) => t.userId)
    const madeOf = new Map(made.map((m) => [m.createdById, m._count._all]))
    const reviewsOf = new Map(reviews.map((r) => [r.reviewedById, r._count._all]))
    return {
      ...header,
      items: page.map((u) => {
        const t = teachingOf.get(u.id) ?? []
        return {
          userId: u.id,
          displayName: u.displayName,
          username: u.username,
          organizationRole: u.memberships[0]?.role ?? null,
          classes: { active: t.filter((x) => !x.classroom.archivedAt).length, archived: t.filter((x) => !!x.classroom.archivedAt).length },
          assignmentsCreated: madeOf.get(u.id) ?? 0,
          recordedReviews: reviewsOf.get(u.id) ?? 0,
        }
      }),
      nextCursor: this.next(me, key, users.length > take, last && { n: last.displayName, i: last.id }),
    }
  }
}

/** One formatter per time zone: building an Intl.DateTimeFormat is costly, and a page has up to 1,000 learners (WP-8 R3). */
const todayFormats = new Map<string, Intl.DateTimeFormat | null>()

/** Today in a learner's own time zone (the streak's reference day, as GET /progress/me). */
function localToday(timeZone: string | null): string {
  const zone = timeZone ?? 'UTC'
  let f = todayFormats.get(zone)
  if (f === undefined) {
    try { f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }) } catch { f = null }
    if (todayFormats.size < 1000) todayFormats.set(zone, f)
  }
  return f ? f.format(new Date()) : new Date().toISOString().slice(0, 10)
}
