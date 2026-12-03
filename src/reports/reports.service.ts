// The reporting core (Phase 5.4 WP-1; plan §4–§9). One place resolves WHO may see WHAT (scope), WHO counts as what
// (classification) and the shared metrics, with a fixed number of grouped queries per call — never one per class or
// learner. Controllers (WP-2 onwards) only call this. Security lives here, not in the frontend:
//
//   • scope first: the organization and its classes are resolved from the caller's relationships BEFORE any data is
//     read, and every query below is restricted to those class ids;
//   • organization admins → the whole organization; teachers → only classes they teach (ClassTeacher); platform admins
//     who are not members → aggregate only (counts and rates; `assertIdentifiable` refuses identifiable data);
//     learners → 403; non-members → 404 (viewOrg);
//   • a classId outside the scope answers 404; teacherId is refused outside organization scope (400).
import { Injectable } from '@nestjs/common'
import { createHash } from 'node:crypto'
import type { CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { badRequest, forbidden, notFound } from '../common/errors'
import { clampLimit, Cursors } from '../common/util'
import { qualifiesAsLearner } from '../common/lifecycle'
import { loadConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { assignmentStatuses } from '../assignments/statuses'
import { LIMITATIONS, RATE_BASIS, assignmentRates, attributeHandIns, classifyPeople, countPopulation, rate, type BasedRate, type Classification, type ClassPlace, type EnrollmentFact, type LimitationKey, type PopulationCounts } from './reports.metrics'
import { parsePeriod, type ReportPeriod } from './reports.timezone'
import type { ScopeFilters } from './reports.dto'

export type ScopeKind = 'organization' | 'teacher' | 'aggregate'

export interface ReportScope {
  kind: ScopeKind
  organizationId: string
  timeZone: string
  /** The classes in scope, after authorization and filters. Every report query is restricted to these ids. */
  classes: { id: string; archived: boolean }[]
  /** Identifies the scope and filters (cursors are bound to it). */
  key: string
  /**
   * Whether the scope is a set of particular classes (teacher scope, or an admin's teacher or class filter) rather than
   * the whole organization. Activity days are not tied to a class, so participation cannot be attributed to such a
   * scope and is reported unavailable (WP-1 remediation, correction 2).
   */
  classBound: boolean
}

export interface Population {
  /** One classification per person in scope (internal; never returned in aggregate scope). */
  classification: Map<string, Classification>
  counts: PopulationCounts
  /** Current learners' places in ACTIVE (non-archived) classes: the basis of active statistics (D5.4-8). */
  activePlaces: ClassPlace[]
}

/** Participation (WP-1 remediation, correction 2): available, or unavailable with the reason. */
export type Participation =
  | { available: true; participants: number; rate: BasedRate }
  | { available: false; participants: null; rate: null; reason: string }

export interface CoreMetrics {
  scope: ScopeKind
  period: { from: string; to: string; timeZone: string }
  generatedAt: string
  /** The overall population of the scope: one classification per person (archived classes as the filter selects). */
  learners: PopulationCounts
  /** The three populations the figures below are computed over, stated explicitly (correction 3). */
  populations: {
    /** Distinct current learners in the scope (= learners.current). */
    currentLearners: number
    /** Distinct current learners with a place in a NON-archived class of the scope: the basis of the assignment rates. */
    assignmentEligibleLearners: number
    /** Distinct current learners in the scope — the participation denominator — or null where participation is unavailable. */
    participationDenominator: number | null
  }
  classes: { active: number; archived: number }
  teachers: number
  assignments: { created: number; createdActive: number; createdArchived: number }
  handIns: { events: number; classAmbiguous: number }
  reviewedSubmissions: number
  participation: Participation
  completionRate: BasedRate
  handInRate: BasedRate
  limitations: string[]
}

const CORE_LIMITATIONS: LimitationKey[] = ['reviewHistory', 'activityPerClass', 'participationTimeZone', 'rateOverlap', 'enrollmentHistory']

/** A metric the summary cannot report, with the reason (plan §7: never shown as zero). */
export interface UnavailableMetric { metric: string; reason: string }

/**
 * The organization summary (WP-2; plan §6, §9.1 `GET /organizations/:id/reports/summary`). The WP-1 core metrics,
 * unchanged, plus the applied filters, the class total, a data-quality block and the metrics that cannot be reported.
 * It never contains names, usernames or user ids, so the same shape serves admin, teacher and aggregate scope.
 */
export interface OrganizationSummary extends Omit<CoreMetrics, 'classes'> {
  filters: { classId: string | null; teacherId: string | null; archived: 'include' | 'exclude' }
  classes: { total: number; active: number; archived: number }
  dataQuality: { unclassifiedEnrollments: number; classAmbiguousHandIns: number }
  unavailable: UnavailableMetric[]
}

/** Period-bound learning history the data model cannot reconstruct (plan §7). Always unavailable in the summary. */
const SUMMARY_UNAVAILABLE: LimitationKey[] = ['lessonCompletionsInPeriod', 'xpInPeriod', 'pastStreaks']

@Injectable()
export class ReportsService {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService) {}

  /** Resolve the caller's reporting scope in an organization. Learners 403, non-members 404. */
  async resolveScope(me: CurrentUser, organizationId: string, filters: ScopeFilters = {}): Promise<ReportScope> {
    const standing = await this.access.viewOrg(me, organizationId)
    if (standing === 'student') throw forbidden('Reports are available to the organization’s staff only.')
    const kind: ScopeKind = standing === 'admin' ? 'organization' : standing === 'platform' ? 'aggregate' : 'teacher'
    if (filters.teacherId && kind !== 'organization') throw badRequest('Filtering by teacher is available to organization admins only.')
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timeZone: true } })
    const rows = await this.prisma.classRoom.findMany({
      where: {
        organizationId,
        ...(kind === 'teacher' ? { teachers: { some: { userId: me.id } } } : {}),
        ...(filters.teacherId ? { teachers: { some: { userId: filters.teacherId } } } : {}),
      },
      select: { id: true, archivedAt: true },
      orderBy: { id: 'asc' },
    })
    let classes = rows.map((c) => ({ id: c.id, archived: !!c.archivedAt }))
    if (filters.classId) {
      // Outside the caller's scope (or unknown) looks the same: not found.
      if (!classes.some((c) => c.id === filters.classId)) throw notFound('That class')
      classes = classes.filter((c) => c.id === filters.classId)
    }
    if (filters.archived === 'exclude') classes = classes.filter((c) => !c.archived)
    const key = createHash('sha256').update(JSON.stringify([kind, organizationId, me.id, filters.classId ?? '', filters.teacherId ?? '', filters.archived ?? 'include'])).digest('hex').slice(0, 24)
    return { kind, organizationId, timeZone: org.timeZone, classes, key, classBound: kind === 'teacher' || !!filters.teacherId || !!filters.classId }
  }

  /** Refuse learner- or teacher-identifiable data in aggregate (platform oversight) scope (D5.4-2, T5.4-5). */
  assertIdentifiable(scope: ReportScope): void {
    if (scope.kind === 'aggregate') throw forbidden('Platform oversight receives aggregate reports only.')
  }

  /** Validate a period in the scope's organization time zone. */
  period(scope: ReportScope, from: unknown, to: unknown): ReportPeriod {
    return parsePeriod(from, to, scope.timeZone)
  }

  /** Classify everyone with enrollment history in scope — one grouped query (plan §5). */
  async population(scope: ReportScope): Promise<Population> {
    const classIds = scope.classes.map((c) => c.id)
    if (!classIds.length) return { classification: new Map(), counts: countPopulation(new Map()), activePlaces: [] }
    const rows = await this.prisma.enrollment.findMany({
      where: { classId: { in: classIds } },
      select: { userId: true, classId: true, leftAt: true, user: { select: { role: true, memberships: { where: { organizationId: scope.organizationId }, select: { role: true } } } } },
    })
    const facts: EnrollmentFact[] = rows.map((r) => ({ userId: r.userId, classId: r.classId, active: r.leftAt === null, orgRole: r.user.memberships[0]?.role ?? null, accountRole: r.user.role }))
    const classification = classifyPeople(facts)
    const archived = new Set(scope.classes.filter((c) => c.archived).map((c) => c.id))
    const activePlaces = facts.filter((f) => f.active && !archived.has(f.classId) && qualifiesAsLearner(f.orgRole, f.accountRole)).map((f) => ({ userId: f.userId, classId: f.classId }))
    return { classification, counts: countPopulation(classification), activePlaces }
  }

  /**
   * The shared metric foundation (plan §6). A fixed number of queries whatever the size of the organization.
   *  • Population and participation: the scope as selected (archived classes included by default, excluded with
   *    `archived=exclude`, D5.4-8). Participation = distinct current learners with an activity day in the period ÷
   *    distinct current learners in the scope (correction 2). In a class-bound scope (teacher scope, or a teacher or
   *    class filter) it is unavailable: activity days are not attributable to a class.
   *  • Assignment rates: unchanged approved definition over (current learner, non-archived assignment) pairs in
   *    non-archived classes — the "assignment-eligible" population, stated in `populations` (correction 3).
   */
  async coreMetrics(scope: ReportScope, period: ReportPeriod): Promise<CoreMetrics> {
    const classIds = scope.classes.map((c) => c.id)
    const activeClassIds = scope.classes.filter((c) => !c.archived).map((c) => c.id)
    const pop = await this.population(scope)
    const inPeriod = { gte: period.startUtc, lt: period.endUtc }
    const currentIds = [...pop.classification].filter(([, k]) => k === 'current').map(([userId]) => userId)
    const participationAvailable = !scope.classBound
    const [teacherRows, created, reviewed, scopeSubs, activeAssignments, activityRows] = await Promise.all([
      classIds.length ? this.prisma.classTeacher.findMany({ where: { classId: { in: classIds } }, select: { userId: true }, distinct: ['userId'] }) : [],
      classIds.length ? this.prisma.assignment.findMany({ where: { classId: { in: classIds }, createdAt: inPeriod }, select: { archivedAt: true } }) : [],
      classIds.length ? this.prisma.submission.count({ where: { classId: { in: classIds }, status: 'reviewed', reviewedAt: inPeriod } }) : 0,
      classIds.length ? this.prisma.submission.findMany({ where: { classId: { in: classIds } }, select: { projectId: true }, distinct: ['projectId'] }) : [],
      activeClassIds.length ? this.prisma.assignment.findMany({ where: { classId: { in: activeClassIds }, archivedAt: null }, select: { id: true, classId: true } }) : [],
      participationAvailable && currentIds.length
        ? this.prisma.activityDay.findMany({ where: { userId: { in: currentIds }, day: { gte: period.from, lte: period.to } }, select: { userId: true }, distinct: ['userId'] })
        : [],
    ])
    // Hand-in events: submission versions in the period, attributed to a class only when unambiguous (T5.4-2).
    const projectIds = scopeSubs.map((s) => s.projectId)
    const [allSubs, versions] = projectIds.length
      ? await Promise.all([
        this.prisma.submission.findMany({ where: { projectId: { in: projectIds } }, select: { projectId: true, classId: true } }),
        this.prisma.projectVersion.findMany({ where: { projectId: { in: projectIds }, kind: 'submission', createdAt: inPeriod }, select: { projectId: true } }),
      ])
      : [[], []]
    const classesOf = new Map<string, Set<string>>()
    for (const s of allSubs) (classesOf.get(s.projectId) ?? classesOf.set(s.projectId, new Set()).get(s.projectId)!).add(s.classId)
    const handIns = attributeHandIns(versions.map((v) => v.projectId), classesOf)
    // Completion and hand-in rates over current learners × non-archived assignments of active classes.
    const statuses = await assignmentStatuses(this.prisma, [...new Set(pop.activePlaces.map((p) => p.userId))], activeAssignments.map((a) => a.id))
    const rates = assignmentRates(pop.activePlaces, activeAssignments, statuses)
    const assignmentEligibleLearners = new Set(pop.activePlaces.map((p) => p.userId)).size
    const participation: Participation = participationAvailable
      ? { available: true, participants: activityRows.length, rate: { ...rate(activityRows.length, currentIds.length), basis: RATE_BASIS.participation } }
      : { available: false, participants: null, rate: null, reason: LIMITATIONS.activityPerClass }
    return {
      scope: scope.kind,
      period: { from: period.from, to: period.to, timeZone: period.timeZone },
      generatedAt: new Date().toISOString(),
      learners: pop.counts,
      populations: { currentLearners: currentIds.length, assignmentEligibleLearners, participationDenominator: participationAvailable ? currentIds.length : null },
      classes: { active: activeClassIds.length, archived: classIds.length - activeClassIds.length },
      teachers: teacherRows.length,
      assignments: { created: created.length, createdActive: created.filter((a) => !a.archivedAt).length, createdArchived: created.filter((a) => !!a.archivedAt).length },
      handIns: { events: handIns.events, classAmbiguous: handIns.ambiguous },
      reviewedSubmissions: reviewed,
      participation,
      completionRate: { ...rates.completion, basis: RATE_BASIS.assignment },
      handInRate: { ...rates.handIn, basis: RATE_BASIS.assignment },
      limitations: CORE_LIMITATIONS.map((k) => LIMITATIONS[k]),
    }
  }

  /**
   * WP-2 — the organization summary. Order matters for security: the scope (and so the caller's authorization:
   * non-members 404, learners 403, teacher filters 400, out-of-scope classes 404) is resolved BEFORE the period is
   * parsed or any metric is read. Everything after that is the accepted WP-1 core, restricted to the scope's classes.
   */
  async summary(me: CurrentUser, organizationId: string, q: { from: unknown; to: unknown } & ScopeFilters): Promise<OrganizationSummary> {
    const filters = { classId: q.classId ?? null, teacherId: q.teacherId ?? null, archived: q.archived ?? 'include' } as const
    const scope = await this.resolveScope(me, organizationId, { classId: q.classId, teacherId: q.teacherId, archived: q.archived })
    const period = this.period(scope, q.from, q.to)
    const m = await this.coreMetrics(scope, period)
    const unavailable: UnavailableMetric[] = SUMMARY_UNAVAILABLE.map((k) => ({ metric: k, reason: LIMITATIONS[k] }))
    if (!m.participation.available) unavailable.unshift({ metric: 'participation', reason: m.participation.reason })
    return {
      ...m,
      filters,
      classes: { total: m.classes.active + m.classes.archived, ...m.classes },
      dataQuality: { unclassifiedEnrollments: m.learners.unclassified, classAmbiguousHandIns: m.handIns.classAmbiguous },
      unavailable,
    }
  }

  /**
   * Cursor pagination foundation (T5.4-4): classes in scope, ordered by (name, id) — a unique key, so keyset
   * continuation gives no duplicates and no gaps under stable data. Scope first: only the scope's class ids are ever
   * paged. The cursor is bound to the caller AND the scope (another caller's, a tampered one, or one from another scope
   * or filter set answers 400).
   */
  async pageScopeClasses(me: CurrentUser, scope: ReportScope, cursor: string | undefined, limit: unknown): Promise<{ items: { id: string; name: string; archived: boolean }[]; nextCursor: string | null }> {
    const take = clampLimit(limit, 50, 200)
    const raw = this.cursors.require(me.id, cursor)
    let after: { name: string; id: string } | null = null
    if (raw !== undefined) {
      const parsed = (() => { try { return JSON.parse(raw) as { s?: string; n?: string; i?: string } } catch { return null } })()
      if (!parsed || parsed.s !== scope.key || typeof parsed.n !== 'string' || typeof parsed.i !== 'string') throw badRequest('That page link is not valid.')
      after = { name: parsed.n, id: parsed.i }
    }
    const ids = scope.classes.map((c) => c.id)
    if (!ids.length) return { items: [], nextCursor: null }
    const rows = await this.prisma.classRoom.findMany({
      where: { id: { in: ids }, ...(after ? { OR: [{ name: { gt: after.name } }, { name: after.name, id: { gt: after.id } }] } : {}) },
      select: { id: true, name: true, archivedAt: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: take + 1,
    })
    const page = rows.slice(0, take)
    const last = page[page.length - 1]
    return {
      items: page.map((c) => ({ id: c.id, name: c.name, archived: !!c.archivedAt })),
      nextCursor: rows.length > take ? this.cursors.encode(me.id, JSON.stringify({ s: scope.key, n: last.name, i: last.id })) : null,
    }
  }
}
