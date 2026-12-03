// Assignments and submissions (classroom-contract.md §5). Ported from the client's AssignmentService, enforced here.
import { Body, Controller, Get, HttpCode, Injectable, Module, Param, Patch, Post, Query, type OnModuleInit } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsBoolean, IsDateString, IsIn, IsObject, IsOptional, IsString, Length, MaxLength } from 'class-validator'
import type { Assignment, Submission } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { ApiError, forbidden, notFound, unprocessable } from '../common/errors'
import { classArchived, currentLearnerWhere, lockActiveClass } from '../common/lifecycle'
import { clampLimit, Cursors, newId } from '../common/util'
import { emptyContent, PROJECT_TYPES, type ProjectTypeName } from '../contracts/content'
import { checkHandInOutcome, fingerprintSpecOf, outcomeView, projectFingerprintOf, type HandInOutcomeVersion } from '../contracts/runOutcome'
import { loadConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { ProjectsModule } from '../projects/projects.controller'
import { ProjectsService, projectView, versionView } from '../projects/projects.service'
import { EntitySyncRegistry } from '../sync/entity-sync'
import { assignmentStatuses, visibleToLearner, type AssignmentStatus } from './statuses'

export class AssignmentCreateDto {
  @ApiProperty() @IsString() @Length(4, 80) classId!: string
  @ApiProperty() @IsString() @Length(1, 120) title!: string
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) description?: string
  @ApiPropertyOptional({ enum: PROJECT_TYPES }) @IsOptional() @IsIn(PROJECT_TYPES as unknown as string[]) projectType?: ProjectTypeName
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(4, 80) templateProjectId?: string
  @ApiPropertyOptional() @IsOptional() @IsDateString() dueAt?: string
}
export class AssignmentPatchDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 120) title?: string
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) description?: string
  @ApiPropertyOptional() @IsOptional() @IsDateString() dueAt?: string
  @ApiPropertyOptional() @IsOptional() @IsBoolean() archived?: boolean
}
export class SubmitDto {
  @ApiProperty() @IsString() @Length(4, 80) projectId!: string
  /**
   * Phase 7 (WP7-9, D7-8 (a)): optional — ONE run outcome the learner chose to attach (reported by the learner's device).
   * Checked strictly by contracts/runOutcome.ts (exact fields at every level, bounds, ≤ 16 KB).
   */
  @ApiPropertyOptional({ type: Object }) @IsOptional() @IsObject() outcome?: Record<string, unknown>
}
export class ReviewDto {
  @ApiProperty() @IsString() @Length(1, 2000) feedback!: string
}

type Status = AssignmentStatus

export function assignmentView(a: Assignment, myStatus?: Status) {
  return {
    id: a.id, classId: a.classId, title: a.title, description: a.description, projectType: a.projectType, templateProjectId: a.templateProjectId,
    dueAt: a.dueAt?.toISOString() ?? null, archivedAt: a.archivedAt?.toISOString() ?? null, createdBy: a.createdById,
    createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(), ...(myStatus ? { myStatus } : {}),
  }
}

/** Phase 7 (WP7-9): what the learner is told about the outcome they attached (null: none attached). */
function handInOutcomeAnswer(o: { matches: boolean; runDate: string } | null) {
  return o ? { reportedBy: 'learner-device' as const, matches: o.matches, runDate: o.runDate } : null
}

export function submissionView(s: Submission, dueAt?: Date | null) {
  return {
    id: s.id, classId: s.classId, assignmentId: s.assignmentId, projectId: s.projectId, versionId: s.versionId, ownerId: s.ownerId, status: s.status,
    late: !!dueAt && s.submittedAt > dueAt, feedback: s.feedback, reviewedBy: s.reviewedById, reviewedAt: s.reviewedAt?.toISOString() ?? null,
    submittedAt: s.submittedAt.toISOString(),
  }
}

@Injectable()
export class AssignmentsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly projects: ProjectsService,
    private readonly registry: EntitySyncRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register('submission', {
      push: async (me, op) => {
        const p = (op.payload ?? {}) as { classId?: string; projectId?: string; assignmentId?: string; outcome?: unknown }
        if (op.action !== 'create' || !p.classId || !p.projectId) return { opId: op.opId, status: 'rejected', error: { code: 'bad_request', message: 'A hand-in needs a class and a project.' } }
        // Phase 7 (WP7-9, W9-11): a queued hand-in's chosen outcome is checked here exactly as on the REST path.
        await this.submit(me, p.classId, p.projectId, p.assignmentId, p.outcome)
        return { opId: op.opId, status: 'applied', revision: 1 }
      },
    })
  }

  async load(me: CurrentUser, id: string) {
    const a = await this.prisma.assignment.findUnique({ where: { id } })
    if (!a) throw notFound('That assignment')
    const access = await this.access.viewClass(me, a.classId).catch(() => { throw notFound('That assignment') })
    return { a, access }
  }

  /** Like load, but an archived assignment the caller (a learner) never started is "not found" for them. */
  async loadVisible(me: CurrentUser, id: string) {
    const r = await this.load(me, id)
    if (r.a.archivedAt && !r.access.isTeacher && !r.access.isOrgAdmin && !visibleToLearner(r.a, await this.statusOf(me.id, r.a))) throw notFound('That assignment')
    return r
  }

  async statusOf(userId: string, a: Assignment): Promise<Status> {
    const sub = await this.prisma.submission.findFirst({ where: { assignmentId: a.id, ownerId: userId } })
    if (sub) return sub.status === 'reviewed' ? 'reviewed' : 'submitted'
    return (await this.prisma.project.count({ where: { ownerId: userId, assignmentId: a.id, deletedAt: null } })) ? 'in_progress' : 'not_started'
  }

  async create(me: CurrentUser, dto: AssignmentCreateDto) {
    const { cls } = await this.access.manageClass(me, dto.classId)
    if (dto.templateProjectId) await this.projects.load(me, dto.templateProjectId)
    // Re-checked under the class lock (Phase 5.3 WP-3): no new assignment in a class being archived.
    return this.prisma.$transaction(async (tx) => {
      await lockActiveClass(tx, cls.id)
      return tx.assignment.create({
        data: {
          id: newId('asg'), classId: cls.id, organizationId: cls.organizationId, title: dto.title.trim(), description: dto.description?.trim() || null,
          projectType: dto.projectType ?? 'programming', templateProjectId: dto.templateProjectId ?? null, dueAt: dto.dueAt ? new Date(dto.dueAt) : null, createdById: me.id,
        },
      })
    })
  }

  /** The student begins: a project of the right type (or a copy of the template) is created once, inside the class. */
  async start(me: CurrentUser, id: string) {
    const { a, access } = await this.load(me, id)
    if (!access.isStudent) throw forbidden('Only students in the class start an assignment.')
    if (access.cls.archivedAt) throw classArchived()
    const existing = await this.prisma.project.findFirst({ where: { ownerId: me.id, assignmentId: a.id, deletedAt: null }, include: { members: true } })
    if (existing) return projectView(existing, 'owner')
    // Archived: a learner with work continues it (above); nobody starts it anew.
    if (a.archivedAt) throw notFound('That assignment')
    let content: unknown = emptyContent(a.projectType as ProjectTypeName)
    if (a.templateProjectId) {
      const t = await this.prisma.projectContent.findUnique({ where: { projectId: a.templateProjectId } })
      if (t) content = t.document
    }
    const p = await this.projects.create(me, { name: a.title, type: a.projectType as ProjectTypeName, content, classId: a.classId, organizationId: a.organizationId, assignmentId: a.id })
    return projectView(p, 'owner')
  }

  /**
   * Hand in: snapshot a submission version; handing in again replaces the earlier hand-in and clears its feedback.
   *
   * Phase 7 (WP7-9, D7-8 (a), W9-1 to W9-9): `outcome` (optional) is the ONE run outcome the learner chose. It is checked
   * strictly BEFORE anything is written (a refused outcome refuses the hand-in, with words), then stored with the new
   * immutable version (SubmissionOutcome), with the server's own fingerprint of that version (from its stored copy) and
   * whether the run was made from it. A hand-in without one stores none: a new version never inherits an earlier outcome.
   */
  async submit(me: CurrentUser, classId: string, projectId: string, assignmentId?: string, outcome?: unknown) {
    let outcomeSize = 0
    if (outcome !== undefined) {
      const check = checkHandInOutcome(outcome)
      if (!check.ok) throw new ApiError(check.status, check.status === 413 ? 'content_too_large' : 'validation_failed', check.message)
      outcomeSize = check.sizeBytes
    }
    const access = await this.access.viewClass(me, classId)
    if (!access.isStudent) throw forbidden('Only students in the class hand in projects.')
    const { project, permission } = await this.projects.load(me, projectId)
    if (permission !== 'owner') throw notFound('That project')
    if (assignmentId) {
      const a = await this.prisma.assignment.findUnique({ where: { id: assignmentId } })
      if (!a || a.classId !== classId) throw notFound('That assignment')
      // An archived assignment only takes hand-ins from learners who already have work for it.
      if (a.archivedAt && !visibleToLearner(a, await this.statusOf(me.id, a))) throw notFound('That assignment')
    }
    return this.prisma.$transaction(async (t) => {
      // No new hand-in in an archived class (Phase 5.3 WP-3, D5.3-2), re-checked under the class lock.
      await lockActiveClass(t, classId)
      // A personal project joins the class it is first handed in to; one that already belongs to a class stays there.
      if (!project.classId) await t.project.update({ where: { id: projectId }, data: { classId, organizationId: access.cls.organizationId, ...(assignmentId ? { assignmentId } : {}) } })
      const c = await t.projectContent.findUniqueOrThrow({ where: { projectId } })
      // WP7-9: an outcome belongs to a Studio (combined) project's run; the server fingerprints ITS copy being handed in,
      // under the specification the outcome's version names (Task A, §16.17: v 1 = PF1, v 2 = PF2; already checked above).
      const serverFingerprint = outcome !== undefined ? projectFingerprintOf(c.document, fingerprintSpecOf((outcome as { v: HandInOutcomeVersion }).v)) : null
      if (outcome !== undefined && (c.kind !== 'combined' || !serverFingerprint)) throw unprocessable('validation_failed', 'Only a run of a Project Studio project can be attached to its hand-in.')
      const v = await this.projects.addVersion(t, { projectId, kind: 'submission', label: 'Handed in', content: c.document, createdById: me.id })
      let attached: { matches: boolean; runDate: string } | null = null
      if (outcome !== undefined && serverFingerprint) {
        const doc = outcome as { project: string; runDate: string }
        const matches = doc.project === serverFingerprint
        await t.submissionOutcome.create({ data: { versionId: v.id, document: outcome as object, sizeBytes: outcomeSize, projectFingerprint: serverFingerprint, matches } })
        attached = { matches, runDate: doc.runDate }
      }
      const previous = await t.submission.findUnique({ where: { projectId_classId: { projectId, classId } } })
      const data = { versionId: v.id, status: 'submitted' as const, feedback: null, reviewedById: null, reviewedAt: null, submittedAt: new Date(), assignmentId: assignmentId ?? previous?.assignmentId ?? project.assignmentId ?? null }
      const submission = previous
        ? await t.submission.update({ where: { id: previous.id }, data })
        : await t.submission.create({ data: { id: newId('sub'), classId, organizationId: access.cls.organizationId, projectId, ownerId: me.id, ...data } })
      return { submission, outcome: attached }
    })
  }

  async progress(me: CurrentUser, id: string) {
    const { a } = await this.load(me, id)
    const { cls } = await this.access.staffViewClass(me, a.classId)
    // The class's current learners only: staff with a kept enrollment are not "not started" learners.
    const roster = await this.prisma.enrollment.findMany({ where: { classId: a.classId, ...currentLearnerWhere(cls.organizationId) }, select: { userId: true } })
    const counts: Record<Status, number> = { not_started: 0, in_progress: 0, submitted: 0, reviewed: 0 }
    const students: { userId: string; status: Status }[] = []
    const statuses = await assignmentStatuses(this.prisma, roster.map((r) => r.userId), [a.id])
    for (const { userId } of roster) {
      const status = statuses.get(`${userId}|${a.id}`) ?? 'not_started'
      counts[status] += 1
      students.push({ userId, status })
    }
    return { total: roster.length, counts, students }
  }
}

@ApiTags('assignments')
@ApiBearerAuth()
@Controller('assignments')
export class AssignmentsController {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly svc: AssignmentsService, private readonly prisma: PrismaService, private readonly access: AccessService) {}

  @Get()
  async list(@Me() me: CurrentUser, @Query('classId') classId?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const take = clampLimit(limit, 50, 100)
    const after = this.cursors.require(me.id, cursor)
    let classIds: string[]
    // Classes where the caller manages assignments: they see archived ones too (marked by archivedAt).
    let managed: Set<string>
    if (classId) {
      const access = await this.access.viewClass(me, classId)
      classIds = [classId]
      managed = new Set(access.isTeacher || access.isOrgAdmin ? [classId] : [])
    } else {
      // Taught classes (archived ones too, for their history) and the classes the caller attends — not archived ones:
      // learners cannot use an archived class's activities (Phase 5.3, D5.3-1). Their own hand-ins stay in /submissions.
      const taught = (await this.prisma.classTeacher.findMany({ where: { userId: me.id }, select: { classId: true } })).map((c) => c.classId)
      managed = new Set(taught)
      classIds = [...new Set([...taught, ...(await this.access.activeEnrolledClassIds(me))])]
    }
    const rows = await this.prisma.assignment.findMany({
      where: { classId: { in: classIds }, ...(after ? { OR: [{ createdAt: { lt: new Date(after.split('|')[0]) } }, { createdAt: new Date(after.split('|')[0]), id: { lt: after.split('|')[1] } }] } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: take + 1,
    })
    const page = rows.slice(0, take)
    const statuses = await assignmentStatuses(this.prisma, [me.id], page.map((a) => a.id))
    const items = []
    for (const a of page) {
      const status = statuses.get(`${me.id}|${a.id}`) ?? 'not_started'
      // Archived and never started: gone from this learner's list (enforced here, not only in the app).
      if (!managed.has(a.classId) && !visibleToLearner(a, status)) continue
      items.push(assignmentView(a, status))
    }
    const last = page[page.length - 1]
    return { items, nextCursor: rows.length > take ? this.cursors.encode(me.id, `${last.createdAt.toISOString()}|${last.id}`) : null }
  }

  @Post()
  async create(@Me() me: CurrentUser, @Body() dto: AssignmentCreateDto) {
    return assignmentView(await this.svc.create(me, dto))
  }

  @Get(':assignmentId')
  async get(@Me() me: CurrentUser, @Param('assignmentId') id: string) {
    const { a, access } = await this.svc.loadVisible(me, id)
    return assignmentView(a, access.isStudent ? await this.svc.statusOf(me.id, a) : undefined)
  }

  @Patch(':assignmentId')
  async update(@Me() me: CurrentUser, @Param('assignmentId') id: string, @Body() dto: AssignmentPatchDto) {
    const { a } = await this.svc.load(me, id)
    await this.access.manageClass(me, a.classId)
    const next = await this.prisma.assignment.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() || null } : {}),
        ...(dto.dueAt !== undefined ? { dueAt: dto.dueAt ? new Date(dto.dueAt) : null } : {}),
        ...(dto.archived !== undefined ? { archivedAt: dto.archived ? new Date() : null } : {}),
        revision: { increment: 1 },
      },
    })
    return assignmentView(next)
  }

  @HttpCode(200)
  @Post(':assignmentId/start')
  start(@Me() me: CurrentUser, @Param('assignmentId') id: string) {
    return this.svc.start(me, id)
  }

  @Get(':assignmentId/progress')
  progress(@Me() me: CurrentUser, @Param('assignmentId') id: string) {
    return this.svc.progress(me, id)
  }

  @Post(':assignmentId/submissions')
  async submit(@Me() me: CurrentUser, @Param('assignmentId') id: string, @Body() dto: SubmitDto) {
    const { a } = await this.svc.loadVisible(me, id)
    const r = await this.svc.submit(me, a.classId, dto.projectId, a.id, dto.outcome)
    return { ...submissionView(r.submission, a.dueAt), outcome: handInOutcomeAnswer(r.outcome) }
  }
}

@ApiTags('submissions')
@ApiBearerAuth()
@Controller()
export class SubmissionsController {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly svc: AssignmentsService, private readonly prisma: PrismaService, private readonly access: AccessService) {}

  @Post('classes/:classId/submissions')
  async freeHandIn(@Me() me: CurrentUser, @Param('classId') classId: string, @Body() dto: SubmitDto) {
    const r = await this.svc.submit(me, classId, dto.projectId, undefined, dto.outcome)
    return { ...submissionView(r.submission), outcome: handInOutcomeAnswer(r.outcome) }
  }

  @Get('classes/:classId/submissions')
  async forClass(@Me() me: CurrentUser, @Param('classId') classId: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    await this.access.staffViewClass(me, classId)
    return this.page(me, { classId }, cursor, limit)
  }

  @Get('submissions')
  mine(@Me() me: CurrentUser, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.page(me, { ownerId: me.id }, cursor, limit)
  }

  private async page(me: CurrentUser, where: { classId?: string; ownerId?: string }, cursor?: string, limit?: string) {
    const take = clampLimit(limit, 50, 100)
    const after = this.cursors.require(me.id, cursor)
    const rows = await this.prisma.submission.findMany({
      where: { ...where, ...(after ? { OR: [{ submittedAt: { lt: new Date(after.split('|')[0]) } }, { submittedAt: new Date(after.split('|')[0]), id: { lt: after.split('|')[1] } }] } : {}) },
      include: { assignment: true }, orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }], take: take + 1,
    })
    const page = rows.slice(0, take)
    const last = page[page.length - 1]
    return { items: page.map((s) => submissionView(s, s.assignment?.dueAt)), nextCursor: rows.length > take ? this.cursors.encode(me.id, `${last.submittedAt.toISOString()}|${last.id}`) : null }
  }

  /** The student who handed in, or a teacher of the class: the submission and the version as it was handed in. */
  @Get('submissions/:submissionId')
  async get(@Me() me: CurrentUser, @Param('submissionId') id: string) {
    const s = await this.prisma.submission.findUnique({ where: { id }, include: { version: { include: { outcome: true } }, project: { include: { members: true } }, assignment: true } })
    if (!s) throw notFound('That submission')
    if (s.ownerId !== me.id) {
      const a = await this.access.classAccess(me, s.classId)
      if (!a || (!a.isTeacher && !a.isOrgAdmin && !a.isOversight)) throw notFound('That submission')
    }
    // Phase 7 (WP7-9): the outcome of THIS version only (null when none was attached); same readers as the content (W9-8).
    return { ...submissionView(s, s.assignment?.dueAt), project: projectView(s.project, s.ownerId === me.id ? 'owner' : 'teacher'), version: versionView(s.version), content: s.version.content, outcome: outcomeView(s.version.outcome) }
  }

  @HttpCode(200)
  @Post('submissions/:submissionId/review')
  async review(@Me() me: CurrentUser, @Param('submissionId') id: string, @Body() dto: ReviewDto) {
    const s = await this.prisma.submission.findUnique({ where: { id }, include: { assignment: true } })
    if (!s) throw notFound('That submission')
    const a = await this.access.classAccess(me, s.classId)
    if (!a) throw notFound('That submission')
    if (!a.isTeacher && !a.isOrgAdmin) throw forbidden('Only the class teacher can review.')
    // Separation of duties (Phase 5.3 remediation): nobody reviews their own hand-in, whatever their role.
    if (s.ownerId === me.id) throw forbidden('You cannot review your own hand-in. Another teacher of the class can review it.')
    if (a.cls.archivedAt) throw classArchived()
    const text = dto.feedback.trim()
    if (!text) throw unprocessable('validation_failed', 'Write some feedback first.')
    const next = await this.prisma.submission.update({ where: { id }, data: { status: 'reviewed', feedback: text, reviewedById: me.id, reviewedAt: new Date() } })
    return submissionView(next, s.assignment?.dueAt)
  }
}

@Module({ imports: [ProjectsModule], controllers: [AssignmentsController, SubmissionsController], providers: [AssignmentsService] })
export class AssignmentsModule {}
