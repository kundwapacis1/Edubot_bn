// Phase 5.4 WP-6 — CSV export of one report (plan §9.1 `GET …/reports/export`, §10). No second calculation engine:
// every row comes from the same service methods as the JSON reports, with the same filters, scope and authorization,
// page by page (200 rows at a time), so the export is streamed and never holds the whole organization in memory.
// Authorization, filter and period checks all happen before the first byte is sent: a refused request is an ordinary
// JSON error, never a half-written file.
import { Injectable } from '@nestjs/common'
import type { CurrentUser } from '../common/auth'
import { badRequest } from '../common/errors'
import { PrismaService } from '../prisma/prisma.service'
import { ReportsService, type OrganizationSummary } from './reports.service'
import { ReportViewsService, type ClassReport, type LearnerReport, type ReportHeader, type TeacherReport } from './reports.views'
import { UNAVAILABLE, csvLine, percentOrUnavailable, type Cell } from './reports.csv'
import type { ExportQueryDto, ReportType } from './reports.dto'

const LABEL: Record<ReportType, string> = { summary: 'Organization summary', classes: 'Class comparison', learners: 'Learner report', teachers: 'Teacher activity' }
const SCOPE_LABEL = { organization: 'Organization (admin)', teacher: 'Own classes (teacher)', aggregate: 'Aggregate (platform oversight)' } as const
const CLASSIFICATION_LABEL = { current: 'Current learner', now_staff: 'Now staff', former: 'Former learner', unclassified: 'Unclassified enrollment' } as const
const PAGE = '200'
/** Learner export pages (WP-8): each page re-classifies the scope, so fewer, larger pages; still bounded. */
const LEARNER_PAGE = 1000

export interface CsvExport { filename: string; body: AsyncIterable<string> }

@Injectable()
export class ReportExportService {
  constructor(private readonly prisma: PrismaService, private readonly core: ReportsService, private readonly views: ReportViewsService) {}

  async export(me: CurrentUser, organizationId: string, q: ExportQueryDto): Promise<CsvExport> {
    const type = q.reportType
    if (type === 'summary' && q.status !== undefined) throw badRequest('The summary export takes no status filter.')
    if (type === 'classes' && q.status !== undefined && !['active', 'archived', 'all'].includes(q.status)) throw badRequest('Class status must be active, archived or all.')
    if (type === 'learners' && q.status !== undefined && !['current', 'staff', 'former', 'all'].includes(q.status)) throw badRequest('Learner status must be current, staff, former or all.')
    if (type === 'teachers' && (q.classId !== undefined || q.teacherId !== undefined || q.archived !== undefined || q.status !== undefined)) throw badRequest('The teacher activity export takes a period only.')
    const base = { from: q.from, to: q.to, classId: q.classId, teacherId: q.teacherId, archived: q.archived }

    // The first page (or the whole summary) is loaded here, so every refusal happens before streaming starts.
    let first: OrganizationSummary | ClassReport | LearnerReport | TeacherReport
    if (type === 'summary') first = await this.core.summary(me, organizationId, base)
    else if (type === 'classes') first = await this.views.classes(me, organizationId, { ...base, status: q.status as ClassReport['filters']['status'] | undefined, limit: PAGE })
    else if (type === 'learners') first = await this.views.learners(me, organizationId, { ...base, status: q.status as LearnerReport['filters']['status'] | undefined, limit: LEARNER_PAGE }, LEARNER_PAGE)
    else first = await this.views.teachers(me, organizationId, { from: q.from, to: q.to, limit: PAGE })
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } })
    const filename = `edubot-${type}-${first.period.from}-to-${first.period.to}.csv`
    const self = this
    async function* body(): AsyncGenerator<string> {
      yield '﻿' + self.preamble(type, org.name, first, q)
      if (type === 'summary') yield* summaryLines(first as OrganizationSummary)
      else if (type === 'classes') {
        yield csvLine(CLASS_HEADER)
        let page = first as ClassReport
        for (;;) {
          for (const r of page.items) yield csvLine(classCells(r))
          if (!page.nextCursor) break
          page = await self.views.classes(me, organizationId, { ...base, status: page.filters.status, cursor: page.nextCursor, limit: PAGE })
        }
      } else if (type === 'learners') {
        let page = first as LearnerReport
        const withProgress = page.scope === 'organization'
        yield csvLine(learnerHeader(withProgress))
        for (;;) {
          for (const r of page.items) yield csvLine(learnerCells(r, withProgress))
          if (!page.nextCursor) break
          page = await self.views.learners(me, organizationId, { ...base, status: page.filters.status, cursor: page.nextCursor, limit: LEARNER_PAGE }, LEARNER_PAGE)
        }
      } else {
        let page = first as TeacherReport
        yield csvLine(['Total teachers', 'Assignments created', 'Recorded reviews'])
        yield csvLine([page.totals.teachers, page.totals.assignmentsCreated, page.totals.recordedReviews])
        // Platform oversight: totals only, never teacher rows (T5.4-5).
        if (page.items) {
          yield '\r\n' + csvLine(['Teacher', 'Username', 'Organization role', 'Active classes taught', 'Archived classes taught', 'Assignments created', 'Recorded reviews'])
          for (;;) {
            for (const r of page.items ?? []) yield csvLine([r.displayName, r.username, r.organizationRole, r.classes.active, r.classes.archived, r.assignmentsCreated, r.recordedReviews])
            if (!page.nextCursor) break
            page = await self.views.teachers(me, organizationId, { from: q.from, to: q.to, cursor: page.nextCursor, limit: PAGE })
          }
        }
      }
      yield self.notes(first)
    }
    return { filename, body: body() }
  }

  private preamble(type: ReportType, orgName: string, h: ReportHeader, q: ExportQueryDto): string {
    const filters = type === 'teachers' ? 'none' : [
      `archived classes: ${q.archived ?? 'include'}`,
      ...(q.classId ? [`class: ${q.classId}`] : []),
      ...(q.teacherId ? [`teacher: ${q.teacherId}`] : []),
      ...(q.status ? [`status: ${q.status}`] : []),
    ].join('; ')
    return [
      csvLine(['Report', LABEL[type]]),
      csvLine(['Organization', orgName]),
      csvLine(['Scope', SCOPE_LABEL[h.scope]]),
      csvLine(['Period', `${h.period.from} to ${h.period.to} (inclusive)`]),
      csvLine(['Time zone', h.period.timeZone]),
      csvLine(['Filters', filters]),
      csvLine(['Generated at (UTC)', h.generatedAt]),
      '\r\n',
    ].join('')
  }

  private notes(h: ReportHeader): string {
    return '\r\n' + [
      csvLine(['Unavailable metrics']),
      ...(h.unavailable.length ? h.unavailable.map((u) => csvLine([u.metric, u.reason])) : [csvLine(['none'])]),
      '\r\n',
      csvLine(['Limitations']),
      ...h.limitations.map((l) => csvLine([l])),
    ].join('')
  }
}

function* summaryLines(s: OrganizationSummary): Generator<string> {
  const rateRow = (label: string, r: { numerator: number; denominator: number; value: number | null; basis: string } | null, note?: string): Cell[] =>
    r ? [label, percentOrUnavailable(r), r.numerator, r.denominator, r.basis] : [label, UNAVAILABLE, '', '', note ?? '']
  yield csvLine(['Metric', 'Value', 'Numerator', 'Denominator', 'Basis or note'])
  const rows: Cell[][] = [
    ['Current learners', s.learners.current], ['Now staff', s.learners.nowStaff], ['Former learners', s.learners.former], ['Unclassified enrollments (data quality)', s.learners.unclassified],
    ['Assignment-eligible learners', s.populations.assignmentEligibleLearners, '', '', 'Current learners with a place in a non-archived class'],
    ['Participation denominator', s.populations.participationDenominator ?? UNAVAILABLE],
    ['Classes (total)', s.classes.total], ['Active classes', s.classes.active], ['Archived classes', s.classes.archived], ['Teachers', s.teachers],
    ['Assignments created in the period', s.assignments.created], ['…of which still active', s.assignments.createdActive], ['…of which archived', s.assignments.createdArchived],
    ['Hand-in events in the period', s.handIns.events], ['…of which class ambiguous', s.handIns.classAmbiguous], ['Reviewed submissions in the period', s.reviewedSubmissions],
    rateRow('Assignment completion rate (%)', s.completionRate),
    rateRow('Hand-in rate (%)', s.handInRate, ''),
    s.participation.available ? rateRow('Participation rate (%)', s.participation.rate) : ['Participation rate (%)', UNAVAILABLE, '', '', s.participation.reason],
  ]
  for (const r of rows) yield csvLine(r)
}

const CLASS_HEADER = ['Class', 'Grade', 'Status', 'Archived at', 'Current learners', 'Now staff', 'Former learners', 'Unclassified enrollments', 'Teachers', 'Assignments created in period', 'Active assignments', 'Hand-ins attributed', 'Hand-ins class ambiguous', 'Reviewed submissions', 'Completion rate (%)', 'Completion numerator', 'Completion denominator', 'Hand-in rate (%)', 'Participation']
function classCells(r: ClassReport['items'][number]): Cell[] {
  return [
    r.name, r.grade, r.archived ? 'archived' : 'active', r.archivedAt,
    r.learners.current, r.learners.nowStaff, r.learners.former, r.learners.unclassified, r.teachers,
    r.assignments.created, r.assignments.active, r.handIns.attributed, r.handIns.classAmbiguous, r.reviewedSubmissions,
    percentOrUnavailable(r.completionRate), r.completionRate?.numerator ?? UNAVAILABLE, r.completionRate?.denominator ?? UNAVAILABLE,
    percentOrUnavailable(r.handInRate), UNAVAILABLE,
  ]
}

const learnerHeader = (withProgress: boolean) => [
  'Learner', 'Username', 'Classification', 'Classes in scope', 'Eligible assignment pairs', 'Handed in', 'Hand-ins in period', 'Hand-ins in period, class ambiguous',
  ...(withProgress ? ['Lessons completed (current)', 'XP (current)', 'Badges (current)', 'Streak (current)', 'Last active day'] : []),
]
function learnerCells(r: LearnerReport['items'][number], withProgress: boolean): Cell[] {
  const classes = r.classes.map((c) => `${c.name}${c.leftAt ? ` (left ${c.leftAt.slice(0, 10)})` : ''}${c.archived ? ' [archived]' : ''}`).join('; ')
  return [
    r.displayName, r.username, CLASSIFICATION_LABEL[r.classification], classes, r.assignments.eligible, r.assignments.handedIn, r.handInsInPeriod, r.handInsClassAmbiguous,
    ...(withProgress ? [r.progress?.lessonsCompleted ?? UNAVAILABLE, r.progress?.xp ?? UNAVAILABLE, r.progress?.badges ?? UNAVAILABLE, r.progress?.streak ?? UNAVAILABLE, r.progress?.lastActiveDay ?? 'none'] : []),
  ]
}
