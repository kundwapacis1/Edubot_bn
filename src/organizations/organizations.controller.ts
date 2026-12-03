import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, Query } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsIn, IsOptional, IsString, Length } from 'class-validator'
import type { OrganizationType, OrgRole, Prisma } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { badRequest, conflict, forbidden, notFound } from '../common/errors'
import { isValidTimeZone } from '../reports/reports.timezone'
import { currentLearnerWhere } from '../common/lifecycle'
import { clampLimit, Cursors, newId } from '../common/util'
import { loadConfig } from '../config/config'
import { lockOrganizationStaff } from '../common/staffLock'
import { PrismaService } from '../prisma/prisma.service'
import { AuditService } from '../audit/audit.service'
import { publicUser } from '../auth/auth.service'

const TYPES: OrganizationType[] = ['school', 'university', 'stem_academy', 'ngo', 'training_center']
const ROLES: OrgRole[] = ['student', 'teacher', 'admin']

export class OrganizationDto {
  @ApiProperty() @IsString() @Length(1, 80) name!: string
  @ApiProperty({ enum: TYPES }) @IsIn(TYPES) type!: OrganizationType
}
export class OrganizationPatchDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) name?: string
  @ApiPropertyOptional({ enum: TYPES }) @IsOptional() @IsIn(TYPES) type?: OrganizationType
  /** Phase 5.4 (T5.4-3): the IANA time zone used for report period boundaries. Validated against the runtime's list. */
  @ApiPropertyOptional({ description: 'IANA time zone, e.g. Africa/Kigali (default UTC)' }) @IsOptional() @IsString() @Length(1, 64) timeZone?: string
}
export class MemberAddDto {
  @ApiProperty({ description: 'username or email' }) @IsString() @Length(1, 254) login!: string
  @ApiProperty({ enum: ROLES }) @IsIn(ROLES) role!: OrgRole
}

/**
 * The caller's admin role, re-read under the staff lock: the check before the lock could be stale if another request
 * demoted or removed the caller meanwhile (Phase 5.1). By membership only: platform oversight is read-only and never
 * stands in for an organization role (Phase 5.3, decision D5.3-11).
 */
async function stillAdmin(tx: Prisma.TransactionClient, me: CurrentUser, organizationId: string): Promise<boolean> {
  const m = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId: me.id } } })
  return m?.role === 'admin'
}

export class OrgClassesQuery {
  @ApiPropertyOptional({ enum: ['all', 'active', 'archived'] }) @IsOptional() @IsIn(['all', 'active', 'archived']) status?: 'all' | 'active' | 'archived'
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 400) cursor?: string
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 4) limit?: string
}

const view = (o: { id: string; name: string; type: OrganizationType; timeZone: string; createdAt: Date; updatedAt: Date }) => ({ id: o.id, name: o.name, type: o.type, timeZone: o.timeZone, createdAt: o.createdAt.toISOString(), updatedAt: o.updatedAt.toISOString() })

@ApiTags('organizations')
@ApiBearerAuth()
@Controller('organizations')
export class OrganizationsController {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService, private readonly audit: AuditService) {}

  @Get()
  async mine(@Me() me: CurrentUser) {
    const ms = await this.prisma.membership.findMany({ where: { userId: me.id, organization: { deletedAt: null } }, include: { organization: true }, orderBy: { createdAt: 'asc' } })
    return ms.map((m) => ({ organization: view(m.organization), role: m.role }))
  }

  /** Teachers (and platform admins) may start an organization; they become its admin. */
  @Post()
  async create(@Me() me: CurrentUser, @Body() dto: OrganizationDto) {
    if (me.role !== 'teacher' && me.role !== 'platform_admin') throw forbidden('Teachers can create an organization.')
    const org = await this.prisma.organization.create({ data: { id: newId('org'), name: dto.name.trim(), type: dto.type } })
    await this.prisma.membership.create({ data: { id: newId('mem'), organizationId: org.id, userId: me.id, role: 'admin' } })
    await this.audit.record({ actorId: me.id, action: 'organization.created', entity: 'organization', entityId: org.id, organizationId: org.id })
    return view(org)
  }

  @Get(':organizationId')
  async get(@Me() me: CurrentUser, @Param('organizationId') id: string) {
    await this.access.viewOrg(me, id)
    const org = await this.prisma.organization.findFirst({ where: { id, deletedAt: null } })
    if (!org) throw notFound('That organization')
    return view(org)
  }

  @Patch(':organizationId')
  async update(@Me() me: CurrentUser, @Param('organizationId') id: string, @Body() dto: OrganizationPatchDto) {
    await this.access.adminOrg(me, id)
    if (dto.timeZone !== undefined && !isValidTimeZone(dto.timeZone)) throw badRequest('That is not a supported time zone. Use an IANA name such as Africa/Kigali or UTC.', [{ field: 'timeZone', issue: 'not an IANA time zone' }])
    const before = await this.prisma.organization.findUniqueOrThrow({ where: { id }, select: { name: true, type: true, timeZone: true } })
    const org = await this.prisma.organization.update({ where: { id }, data: { ...(dto.name ? { name: dto.name.trim() } : {}), ...(dto.type ? { type: dto.type } : {}), ...(dto.timeZone !== undefined ? { timeZone: dto.timeZone } : {}) } })
    // Phase 5.5 WP-4 (N1, D5.5-7): one event when a setting really changed. It records THAT settings changed — never
    // which one or its old or new value.
    if (before.name !== org.name || before.type !== org.type || before.timeZone !== org.timeZone) {
      await this.audit.record({ actorId: me.id, action: 'organization.updated', entity: 'organization', entityId: id, organizationId: id })
    }
    return view(org)
  }

  /**
   * Admins see every member. Teachers (least privilege, Phase 3.5) see the organization's staff — teachers and admins, so
   * they can find a co-teacher — and only the learners enrolled in classes they teach; other learners are not theirs to
   * see. Students: 403.
   */
  @Get(':organizationId/members')
  async members(@Me() me: CurrentUser, @Param('organizationId') id: string) {
    const role = await this.access.viewOrg(me, id)
    if (role === 'student') throw forbidden('Only teachers and admins can see the members.')
    // Platform oversight (D5.3-11) reads what an admin reads; it cannot change anything (adminOrg refuses it).
    const scope: Prisma.MembershipWhereInput = role === 'admin' || role === 'platform' ? { organizationId: id } : {
      organizationId: id,
      OR: [
        { role: { in: ['teacher', 'admin'] } },
        { user: { enrollments: { some: { leftAt: null, classroom: { organizationId: id, teachers: { some: { userId: me.id } } } } } } },
      ],
    }
    const ms = await this.prisma.membership.findMany({ where: scope, include: { user: true }, orderBy: { createdAt: 'asc' } })
    return { items: ms.map((m) => ({ user: publicUser(m.user, false), role: m.role })), nextCursor: null }
  }

  /**
   * Every class of the organization (Phase 5.3 WP-4, decision D5.3-6), for its admins — and platform oversight, read
   * only. Teachers and learners 403, non-members 404 (no class of another organization is ever disclosed). Active and
   * archived classes are marked; `status` filters. Paged by id with a cursor bound to the caller; three queries per page
   * whatever its size (classes with teacher and current-learner counts, former-learner counts), never one per class.
   * No join codes here: they stay on the class page, for its teachers and admins.
   */
  @Get(':organizationId/classes')
  async classes(@Me() me: CurrentUser, @Param('organizationId') id: string, @Query() q: OrgClassesQuery) {
    await this.access.adminViewOrg(me, id)
    const take = clampLimit(q.limit, 100, 200)
    const after = this.cursors.require(me.id, q.cursor)
    const status = q.status ?? 'all'
    const rows = await this.prisma.classRoom.findMany({
      where: {
        organizationId: id,
        ...(status === 'active' ? { archivedAt: null } : status === 'archived' ? { archivedAt: { not: null } } : {}),
        ...(after ? { id: { gt: after } } : {}),
      },
      // learnerCount = current learners (shared rule, common/lifecycle.ts): staff with a kept enrollment are not counted.
      include: { _count: { select: { teachers: true, enrollments: { where: currentLearnerWhere(id) } } } },
      orderBy: { id: 'asc' }, take: take + 1,
    })
    const page = rows.slice(0, take)
    const former = page.length
      ? await this.prisma.enrollment.groupBy({ by: ['classId'], where: { classId: { in: page.map((c) => c.id) }, leftAt: { not: null } }, _count: { _all: true } })
      : []
    const formerBy = new Map(former.map((f) => [f.classId, f._count._all]))
    return {
      items: page.map((c) => ({
        id: c.id, organizationId: c.organizationId, name: c.name, grade: c.grade, archivedAt: c.archivedAt?.toISOString() ?? null,
        joinCodeEnabled: c.joinCodeEnabled, classroomSignInEnabled: c.classroomSignInEnabled, revision: c.revision,
        teacherCount: c._count.teachers, learnerCount: c._count.enrollments, formerLearnerCount: formerBy.get(c.id) ?? 0,
        createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString(),
      })),
      nextCursor: rows.length > take ? this.cursors.encode(me.id, page[page.length - 1].id) : null,
    }
  }

  @Post(':organizationId/members')
  async addMember(@Me() me: CurrentUser, @Param('organizationId') id: string, @Body() dto: MemberAddDto) {
    await this.access.adminOrg(me, id)
    const login = dto.login.trim().toLowerCase()
    const user = await this.prisma.user.findFirst({ where: { deletedAt: null, OR: [{ username: login }, { email: login }] } })
    if (!user) throw notFound('That person')
    // A role change must not leave the organization without an admin (removal already had this rule). Checked and written
    // under the organization's staff lock, so two concurrent demotions cannot both see "two admins" (Phase 5.1).
    const { m, previous } = await this.prisma.$transaction(async (tx) => {
      await lockOrganizationStaff(tx, id)
      if (!(await stillAdmin(tx, me, id))) throw forbidden('Only an admin of this organization can do that.')
      const current = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: id, userId: user.id } } })
      if (current?.role === 'admin' && dto.role !== 'admin' && (await tx.membership.count({ where: { organizationId: id, role: 'admin' } })) === 1) {
        throw conflict('last_admin', 'An organization needs at least one admin. Make someone else an admin first.')
      }
      // D5-6 (Phase 5.1): staff who still teach a class here cannot become students — class access comes from ClassTeacher
      // rows, so they would keep managing classes. Nothing is removed for them: another teacher takes the classes first.
      // Under the same lock as addTeacher, so a co-teacher assignment cannot slip in between this check and the change.
      if (current && current.role !== 'student' && dto.role === 'student') {
        const taught = await tx.classTeacher.count({ where: { userId: user.id, classroom: { organizationId: id } } })
        if (taught) throw conflict('teaches_classes', `This person still teaches ${taught} class${taught === 1 ? '' : 'es'} here. Remove them as a teacher of ${taught === 1 ? 'it' : 'them'} first.`)
      }
      const m = await tx.membership.upsert({
        where: { organizationId_userId: { organizationId: id, userId: user.id } },
        create: { id: newId('mem'), organizationId: id, userId: user.id, role: dto.role },
        update: { role: dto.role },
      })
      return { m, previous: current?.role ?? null }
    })
    // One event per actual change (no event when the role was already the one asked for). Ids only: no names or emails.
    const action = previous === null ? 'membership.added' : previous !== m.role ? 'membership.role_changed' : null
    // Phase 5.5 WP-4 (P1): the member's user id as the related subject, so the event still names them after a removal.
    if (action) await this.audit.record({ actorId: me.id, action, entity: 'membership', entityId: m.id, relatedEntityId: user.id, organizationId: id })
    return { id: m.id, organizationId: id, userId: user.id, role: m.role, createdAt: m.createdAt.toISOString() }
  }

  /** Admins remove members; anyone may leave. The last admin cannot leave (the organization would be ownerless). */
  @HttpCode(204)
  @Delete(':organizationId/members/:userId')
  async removeMember(@Me() me: CurrentUser, @Param('organizationId') id: string, @Param('userId') userId: string): Promise<void> {
    const role = await this.access.viewOrg(me, id)
    if (userId !== me.id && role !== 'admin') throw forbidden('Only an admin of this organization can do that.')
    // Every check and write runs under the organization's staff lock (Phase 5.1), so concurrent removals and demotions
    // see each other's results; a refusal changes nothing.
    const target = await this.prisma.$transaction(async (tx) => {
      await lockOrganizationStaff(tx, id)
      if (userId !== me.id && !(await stillAdmin(tx, me, id))) throw forbidden('Only an admin of this organization can do that.')
      const target = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: id, userId } } })
      if (!target) throw notFound('That member')
      if (target.role === 'admin' && (await tx.membership.count({ where: { organizationId: id, role: 'admin' } })) === 1) {
        throw conflict('last_admin', 'An organization needs at least one admin.')
      }
      // Removing a member also removes them as a teacher of the organization's classes; a class whose only teacher they
      // are would be left with nobody to manage it (DELETE /classes/:id/teachers refuses that already).
      const taught = await tx.classTeacher.findMany({ where: { userId, classroom: { organizationId: id } }, select: { classId: true } })
      const soleTeacher = taught.length
        ? (await tx.classTeacher.groupBy({ by: ['classId'], where: { classId: { in: taught.map((t) => t.classId) } }, _count: { _all: true } })).filter((g) => g._count._all === 1).length
        : 0
      if (soleTeacher) throw conflict('last_teacher', `This person is the only teacher of ${soleTeacher} class${soleTeacher === 1 ? '' : 'es'}. Add another teacher to ${soleTeacher === 1 ? 'it' : 'them'} first.`)
      const ending = await tx.enrollment.findMany({ where: { userId, leftAt: null, classroom: { organizationId: id } }, select: { classId: true }, orderBy: { classId: 'asc' } })
      await tx.enrollment.updateMany({ where: { userId, leftAt: null, classroom: { organizationId: id } }, data: { leftAt: new Date() } })
      // Phase 5.5 WP-4 (N3): each enrollment this removal ends gets its lifecycle event in the SAME transaction —
      // `enrollment.left` when members remove themselves, `enrollment.removed` when an admin removes them.
      for (const e of ending) {
        await this.audit.recordLifecycle(tx, { action: userId === me.id ? 'enrollment.left' : 'enrollment.removed', actorId: me.id, entityId: userId, relatedEntityId: e.classId, organizationId: id })
      }
      await tx.classTeacher.deleteMany({ where: { userId, classroom: { organizationId: id } } })
      await tx.membership.delete({ where: { id: target.id } })
      return target
    })
    await this.audit.record({ actorId: me.id, action: 'membership.removed', entity: 'membership', entityId: target.id, relatedEntityId: userId, organizationId: id })
  }
}

@Module({ controllers: [OrganizationsController] })
export class OrganizationsModule {}
