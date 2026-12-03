import { Body, Controller, Delete, Get, Injectable, Module, Param, Patch, Post, Query } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Length, MaxLength, Min } from 'class-validator'
import { Transform } from 'class-transformer'
import type { CurriculumResource, CurriculumResourceEvent, CurriculumResourceStatus, CurriculumResourceType, Prisma } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../common/errors'
import { newId } from '../common/util'
import { PrismaService } from '../prisma/prisma.service'
import { AuditService } from '../audit/audit.service'

const TYPES: CurriculumResourceType[] = ['guide', 'workbook']
const STATUSES: CurriculumResourceStatus[] = ['draft', 'submitted', 'approved', 'rejected', 'published']
const UNIT_ID = /^AI-(?:N|G[1-9]|G1[0-2])-U[1-6]$/

export class ResourceCreateDto {
  @ApiProperty({ enum: TYPES }) @IsIn(TYPES) type!: CurriculumResourceType
  @ApiProperty() @IsString() @Length(8, 40) unitId!: string
  @ApiProperty() @IsString() @Length(4, 80) organizationId!: string
  @ApiProperty() @IsString() @Length(1, 160) title!: string
  @ApiProperty({ type: Object }) @IsObject() content!: unknown
}

export class ResourcePatchDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) expectedRevision?: number
  @ApiPropertyOptional({ enum: TYPES }) @IsOptional() @IsIn(TYPES) type?: CurriculumResourceType
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(8, 40) unitId?: string
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 160) title?: string
  @ApiPropertyOptional({ type: Object }) @IsOptional() @IsObject() content?: unknown
}

export class ResourceRejectDto {
  @ApiProperty() @IsString() @Length(1, 2000) reason!: string
}

export class ManagerAssignmentDto {
  @ApiProperty({ description: 'Username or email of the person receiving the authority.' }) @IsString() @Length(1, 254) login!: string
}

export class ResourceQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) search?: string
  @ApiPropertyOptional({ enum: TYPES }) @IsOptional() @IsIn(TYPES) type?: CurriculumResourceType
  @ApiPropertyOptional({ enum: STATUSES }) @IsOptional() @IsIn(STATUSES) status?: CurriculumResourceStatus
  @ApiPropertyOptional() @IsOptional() @IsString() organizationId?: string
  @ApiPropertyOptional({ description: 'Include soft-deleted resources for authorized recovery.' }) @IsOptional() @Transform(({ value }) => value === true || value === 'true' || value === '1') @IsBoolean() includeArchived?: boolean
}

type ResourceWithEvents = CurriculumResource & { events?: unknown[]; revisions?: unknown[] }

function contentOf(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw unprocessable('invalid_content', 'Resource content must be an object.')
  const value = input as Record<string, unknown>
  const arrays = ['objectives', 'materials', 'activities']
  for (const key of arrays) {
    if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].some((x) => typeof x !== 'string' || !x.trim()))) {
      throw unprocessable('invalid_content', `${key} must contain non-empty text items.`)
    }
  }
  for (const key of ['purpose', 'assessment', 'answerGuidance', 'teacherNotes']) {
    if (value[key] !== undefined && typeof value[key] !== 'string') throw unprocessable('invalid_content', `${key} must be text.`)
  }
  if (!Array.isArray(value.objectives) || !value.objectives.length || !Array.isArray(value.activities) || !value.activities.length || typeof value.purpose !== 'string' || !value.purpose.trim()) {
    throw unprocessable('invalid_content', 'Purpose, objectives, and activities are required.')
  }
  return value
}

function view(r: ResourceWithEvents, includeHistory = false) {
  return {
    id: r.id, type: r.type, unitId: r.unitId, organizationId: r.organizationId, ownerId: r.ownerId, title: r.title,
    content: r.content, status: r.status, revision: r.revision, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
    approvedById: r.approvedById, approvedAt: r.approvedAt?.toISOString() ?? null, rejectedById: r.rejectedById,
    rejectedAt: r.rejectedAt?.toISOString() ?? null, rejectionReason: r.rejectionReason, publishedById: r.publishedById,
    publishedAt: r.publishedAt?.toISOString() ?? null,
    archivedAt: r.deletedAt?.toISOString() ?? null,
    ...(includeHistory ? { events: r.events ?? [], revisions: r.revisions ?? [] } : {}),
  }
}

@Injectable()
export class ResourcesService {
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService, private readonly audit: AuditService) {}

  private async manager(me: CurrentUser): Promise<boolean> {
    const assignment = await this.prisma.platformManagerAssignment.findUnique({ where: { userId: me.id } })
    return !!assignment && !assignment.revokedAt
  }

  private async orgAccess(me: CurrentUser, organizationId: string, manage = false): Promise<void> {
    const role = await this.access.orgRole(me.id, organizationId)
    if (!role) throw notFound('That resource')
    if (manage && role === 'student') throw forbidden('Only teachers and organization admins can manage resources.')
  }

  private async load(me: CurrentUser, id: string, includeHistory = false): Promise<{ resource: ResourceWithEvents; canManage: boolean; isManager: boolean }> {
    const resource = await this.prisma.curriculumResource.findFirst({
      where: { id, deletedAt: null },
      include: includeHistory ? { events: { orderBy: { createdAt: 'asc' } }, revisions: { orderBy: { number: 'asc' } } } : undefined,
    }) as ResourceWithEvents | null
    if (!resource) throw notFound('That resource')
    const isManager = await this.manager(me)
    const role = await this.access.orgRole(me.id, resource.organizationId)
    if (!role && !isManager) throw notFound('That resource')
    const canManage = role !== 'student' && (resource.ownerId === me.id || role === 'admin' || me.role === 'content_author')
    if (resource.status !== 'published' && !canManage && !isManager) throw notFound('That resource')
    return { resource, canManage, isManager }
  }

  private async record(tx: Prisma.TransactionClient, resource: CurriculumResource, actorId: string, event: CurriculumResourceEvent, fromStatus: CurriculumResourceStatus | null, feedback?: string) {
    await tx.curriculumResourceEventRecord.create({ data: { id: newId('rse'), resourceId: resource.id, organizationId: resource.organizationId, event, fromStatus, toStatus: resource.status, actorId, feedback: feedback ?? null } })
    await tx.curriculumResourceRevision.create({ data: { id: newId('rsr'), resourceId: resource.id, number: resource.revision, status: resource.status, event, title: resource.title, content: resource.content as Prisma.InputJsonValue, actorId, feedback: feedback ?? null } })
  }

  async list(me: CurrentUser, q: ResourceQueryDto) {
    const isManager = await this.manager(me)
    if (q.organizationId && !isManager) await this.orgAccess(me, q.organizationId)
    const organizations = q.organizationId ? [q.organizationId] : (await this.prisma.membership.findMany({ where: { userId: me.id }, select: { organizationId: true } })).map((x) => x.organizationId)
    const where: Prisma.CurriculumResourceWhereInput = {
      ...(q.includeArchived ? {} : { deletedAt: null }), ...(isManager && !q.organizationId ? {} : { organizationId: { in: organizations } }), ...(q.type ? { type: q.type } : {}), ...(q.status ? { status: q.status } : {}),
      ...(q.search ? { OR: [{ title: { contains: q.search.trim(), mode: 'insensitive' } }, { unitId: { contains: q.search.trim(), mode: 'insensitive' } }] } : {}),
    }
    const rows = await this.prisma.curriculumResource.findMany({ where, orderBy: { updatedAt: 'desc' } })
    return { items: rows.filter((r) => r.status === 'published' || isManager || r.ownerId === me.id || me.role === 'content_author').map((r) => view(r)), nextCursor: null }
  }

  async create(me: CurrentUser, dto: ResourceCreateDto) {
    if (!UNIT_ID.test(dto.unitId)) throw unprocessable('invalid_unit', 'That curriculum unit does not exist.')
    await this.orgAccess(me, dto.organizationId, true)
    const content = contentOf(dto.content)
    const resource = await this.prisma.$transaction(async (tx) => {
      const r = await tx.curriculumResource.create({ data: { id: newId('res'), type: dto.type, unitId: dto.unitId, organizationId: dto.organizationId, ownerId: me.id, title: dto.title.trim(), content: content as Prisma.InputJsonValue } })
      await this.record(tx, r, me.id, 'created', null)
      return r
    })
    await this.audit.record({ actorId: me.id, action: 'resource.created', entity: 'curriculum_resource', entityId: resource.id, organizationId: resource.organizationId })
    return view(resource)
  }

  async get(me: CurrentUser, id: string) {
    const r = await this.load(me, id, true)
    return view(r.resource, r.canManage || r.isManager)
  }

  async update(me: CurrentUser, id: string, dto: ResourcePatchDto) {
    const current = await this.load(me, id)
    if (!current.canManage) throw forbidden('Only the resource owner or an organization manager can edit it.')
    if (dto.expectedRevision === undefined) throw badRequest('expectedRevision is required when editing a resource.')
    if (dto.expectedRevision !== current.resource.revision) throw conflict('stale_revision', 'This resource changed elsewhere. Reload it before saving.', { currentRevision: current.resource.revision })
    if (dto.unitId && !UNIT_ID.test(dto.unitId)) throw unprocessable('invalid_unit', 'That curriculum unit does not exist.')
    const content = dto.content === undefined ? current.resource.content : contentOf(dto.content)
    const nextStatus: CurriculumResourceStatus = current.resource.status === 'published' || current.resource.status === 'approved' || current.resource.status === 'rejected' ? 'draft' : current.resource.status
    const updated = await this.prisma.$transaction(async (tx) => {
      const r = await tx.curriculumResource.updateMany({ where: { id, revision: dto.expectedRevision, deletedAt: null }, data: {
        ...(dto.type ? { type: dto.type } : {}), ...(dto.unitId ? { unitId: dto.unitId } : {}), ...(dto.title ? { title: dto.title.trim() } : {}),
        content: content as Prisma.InputJsonValue, status: nextStatus, revision: { increment: 1 }, approvedById: null, approvedAt: null, rejectedById: null, rejectedAt: null, rejectionReason: null, publishedById: null, publishedAt: null,
      } })
      if (r.count !== 1) throw conflict('stale_revision', 'This resource changed elsewhere. Reload it before saving.')
      const result = await tx.curriculumResource.findUniqueOrThrow({ where: { id } })
      await this.record(tx, result, me.id, 'updated', current.resource.status)
      return result
    })
    await this.audit.record({ actorId: me.id, action: 'resource.updated', entity: 'curriculum_resource', entityId: id, organizationId: updated.organizationId })
    return view(updated)
  }

  async archive(me: CurrentUser, id: string) {
    const current = await this.load(me, id)
    if (!current.canManage) throw forbidden('Only the resource owner or an organization manager can remove it.')
    const r = await this.prisma.$transaction(async (tx) => {
      const archived = await tx.curriculumResource.update({ where: { id }, data: { deletedAt: new Date(), status: 'draft', revision: { increment: 1 }, approvedById: null, approvedAt: null, rejectedById: null, rejectedAt: null, rejectionReason: null, publishedById: null, publishedAt: null } })
      await this.record(tx, archived, me.id, 'archived', current.resource.status)
      return archived
    })
    await this.audit.record({ actorId: me.id, action: 'resource.archived', entity: 'curriculum_resource', entityId: id, organizationId: r.organizationId })
    return view(r)
  }

  async restore(me: CurrentUser, id: string) {
    const r = await this.prisma.curriculumResource.findUnique({ where: { id } })
    if (!r) throw notFound('That resource')
    await this.orgAccess(me, r.organizationId, true)
    const isOwner = r.ownerId === me.id || (await this.access.orgRole(me.id, r.organizationId)) === 'admin' || me.role === 'content_author'
    if (!isOwner) throw forbidden('Only the resource owner or an organization manager can restore it.')
    const restored = await this.prisma.$transaction(async (tx) => {
      const resource = await tx.curriculumResource.update({ where: { id }, data: { deletedAt: null, status: 'draft', revision: { increment: 1 }, approvedById: null, approvedAt: null, rejectedById: null, rejectedAt: null, rejectionReason: null, publishedById: null, publishedAt: null } })
      await this.record(tx, resource, me.id, 'restored', 'draft')
      return resource
    })
    return view(restored)
  }

  async submit(me: CurrentUser, id: string) {
    const current = await this.load(me, id)
    if (!current.canManage) throw forbidden('Only the resource owner or an organization manager can submit it.')
    if (current.resource.status !== 'draft' && current.resource.status !== 'rejected') throw conflict('invalid_transition', 'Only a draft or rejected resource can be submitted.')
    const r = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.curriculumResource.update({ where: { id }, data: { status: 'submitted', revision: { increment: 1 }, rejectedById: null, rejectedAt: null, rejectionReason: null } })
      await this.record(tx, updated, me.id, 'submitted', current.resource.status)
      return updated
    })
    return view(r)
  }

  async approve(me: CurrentUser, id: string) {
    if (!(await this.manager(me))) throw forbidden('Only an explicitly assigned Platform Manager can approve resources.')
    const current = await this.load(me, id)
    if (current.resource.status !== 'submitted') throw conflict('invalid_transition', 'Only a submitted resource can be approved.')
    const r = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.curriculumResource.update({ where: { id }, data: { status: 'approved', revision: { increment: 1 }, approvedById: me.id, approvedAt: new Date(), rejectedById: null, rejectedAt: null, rejectionReason: null } })
      await this.record(tx, updated, me.id, 'approved', current.resource.status)
      return updated
    })
    await this.audit.record({ actorId: me.id, action: 'resource.approved', entity: 'curriculum_resource', entityId: id, organizationId: r.organizationId })
    return view(r)
  }

  async reject(me: CurrentUser, id: string, dto: ResourceRejectDto) {
    if (!(await this.manager(me))) throw forbidden('Only an explicitly assigned Platform Manager can reject resources.')
    const current = await this.load(me, id)
    if (current.resource.status !== 'submitted') throw conflict('invalid_transition', 'Only a submitted resource can be rejected.')
    const r = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.curriculumResource.update({ where: { id }, data: { status: 'rejected', revision: { increment: 1 }, rejectedById: me.id, rejectedAt: new Date(), rejectionReason: dto.reason.trim(), approvedById: null, approvedAt: null } })
      await this.record(tx, updated, me.id, 'rejected', current.resource.status, dto.reason.trim())
      return updated
    })
    await this.audit.record({ actorId: me.id, action: 'resource.rejected', entity: 'curriculum_resource', entityId: id, organizationId: r.organizationId })
    return view(r)
  }

  async publish(me: CurrentUser, id: string) {
    if (!(await this.manager(me))) throw forbidden('Only an explicitly assigned Platform Manager can publish resources.')
    const current = await this.load(me, id)
    if (current.resource.status !== 'approved') throw conflict('invalid_transition', 'Only an approved resource can be published.')
    const r = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.curriculumResource.update({ where: { id }, data: { status: 'published', revision: { increment: 1 }, publishedById: me.id, publishedAt: new Date() } })
      await this.record(tx, updated, me.id, 'published', current.resource.status)
      return updated
    })
    await this.audit.record({ actorId: me.id, action: 'resource.published', entity: 'curriculum_resource', entityId: id, organizationId: r.organizationId })
    return view(r)
  }
}

@ApiTags('resources')
@ApiBearerAuth()
@Controller('resources')
export class ResourcesController {
  constructor(private readonly resources: ResourcesService) {}
  @Get() list(@Me() me: CurrentUser, @Query() q: ResourceQueryDto) { return this.resources.list(me, q) }
  @Post() create(@Me() me: CurrentUser, @Body() dto: ResourceCreateDto) { return this.resources.create(me, dto) }
  @Get(':id') get(@Me() me: CurrentUser, @Param('id') id: string) { return this.resources.get(me, id) }
  @Patch(':id') update(@Me() me: CurrentUser, @Param('id') id: string, @Body() dto: ResourcePatchDto) { return this.resources.update(me, id, dto) }
  @Delete(':id') archive(@Me() me: CurrentUser, @Param('id') id: string) { return this.resources.archive(me, id) }
  @Post(':id/restore') restore(@Me() me: CurrentUser, @Param('id') id: string) { return this.resources.restore(me, id) }
  @Post(':id/submit') submit(@Me() me: CurrentUser, @Param('id') id: string) { return this.resources.submit(me, id) }
  @Post(':id/approve') approve(@Me() me: CurrentUser, @Param('id') id: string) { return this.resources.approve(me, id) }
  @Post(':id/reject') reject(@Me() me: CurrentUser, @Param('id') id: string, @Body() dto: ResourceRejectDto) { return this.resources.reject(me, id, dto) }
  @Post(':id/publish') publish(@Me() me: CurrentUser, @Param('id') id: string) { return this.resources.publish(me, id) }
}

@ApiTags('platform-managers')
@ApiBearerAuth()
@Controller('platform-managers')
export class PlatformManagersController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  private async requireAdmin(me: CurrentUser) {
    if (me.role !== 'platform_admin') throw forbidden('Only a platform administrator can assign Platform Manager authority.')
  }

  @Get('me')
  async me(@Me() me: CurrentUser) {
    const assignment = await this.prisma.platformManagerAssignment.findUnique({ where: { userId: me.id }, select: { revokedAt: true } })
    return { isPlatformManager: !!assignment && !assignment.revokedAt }
  }

  @Get()
  async list(@Me() me: CurrentUser) {
    await this.requireAdmin(me)
    return this.prisma.platformManagerAssignment.findMany({ where: { revokedAt: null }, include: { user: true }, orderBy: { assignedAt: 'asc' } })
  }

  @Post()
  async assign(@Me() me: CurrentUser, @Body() dto: ManagerAssignmentDto) {
    await this.requireAdmin(me)
    const login = dto.login.trim().toLowerCase()
    const user = await this.prisma.user.findFirst({ where: { deletedAt: null, OR: [{ username: login }, { email: login }] } })
    if (!user) throw notFound('That person')
    const assignment = await this.prisma.platformManagerAssignment.upsert({ where: { userId: user.id }, create: { id: newId('pma'), userId: user.id, assignedById: me.id }, update: { assignedById: me.id, assignedAt: new Date(), revokedAt: null } })
    await this.audit.record({ actorId: me.id, action: 'platform_manager.assigned', entity: 'platform_manager', entityId: assignment.id })
    return assignment
  }

  @Delete(':userId')
  async revoke(@Me() me: CurrentUser, @Param('userId') userId: string) {
    await this.requireAdmin(me)
    const assignment = await this.prisma.platformManagerAssignment.findUnique({ where: { userId } })
    if (!assignment || assignment.revokedAt) throw notFound('That Platform Manager assignment')
    const revoked = await this.prisma.platformManagerAssignment.update({ where: { userId }, data: { revokedAt: new Date() } })
    await this.audit.record({ actorId: me.id, action: 'platform_manager.revoked', entity: 'platform_manager', entityId: revoked.id })
    return revoked
  }
}

@Module({ controllers: [ResourcesController, PlatformManagersController], providers: [ResourcesService] })
export class ResourcesModule {}
