import { Body, Controller, Delete, Get, Headers, HttpCode, Module, Param, Patch, Post, Put, Query, Res } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsBoolean, IsDefined, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator'
import type { Response } from 'express'
import type { Visibility } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { badRequest } from '../common/errors'
import { clampLimit, Cursors } from '../common/util'
import { PROJECT_TYPES, type ProjectTypeName } from '../contracts/content'
import { loadConfig } from '../config/config'
import { ProjectsService, projectView, versionView } from './projects.service'

const VIS: Visibility[] = ['private', 'class', 'organization', 'public']

/** No ownerId, organizationId, classId or assignmentId: the server derives them (unknown fields are refused). */
export class ProjectCreateDto {
  @ApiPropertyOptional({ description: 'client-proposed id (offline creation)' }) @IsOptional() @IsString() @Length(4, 80) id?: string
  @ApiProperty() @IsString() @MaxLength(100) name!: string
  @ApiProperty({ enum: PROJECT_TYPES }) @IsIn(PROJECT_TYPES as unknown as string[]) type!: ProjectTypeName
  @ApiPropertyOptional({ description: 'ProjectContent document' }) @IsOptional() content?: unknown
}
export class ProjectPatchDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) name?: string
  @ApiPropertyOptional({ enum: VIS }) @IsOptional() @IsIn(VIS) visibility?: Visibility
  @ApiPropertyOptional() @IsOptional() @IsBoolean() everPreviewed?: boolean
}
export class ContentDto {
  @ApiProperty({ description: 'ProjectContent document' }) @IsDefined() content!: unknown
}
export class CheckpointDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) label?: string
}
export class MemberDto {
  @ApiProperty({ enum: ['editor', 'viewer'] }) @IsIn(['editor', 'viewer']) permission!: 'editor' | 'viewer'
}

function ifMatch(header: string | undefined): number | undefined {
  if (header === undefined) return undefined
  const n = Number(header.replace(/"/g, ''))
  if (!Number.isInteger(n) || n < 0) throw badRequest('If-Match must be a revision number.')
  return n
}

@ApiTags('projects')
@ApiBearerAuth()
@Controller('projects')
export class ProjectsController {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  async list(@Me() me: CurrentUser, @Query('cursor') cursor?: string, @Query('limit') limit?: string, @Query('type') type?: string, @Query('role') role?: string) {
    const take = clampLimit(limit, 50, 100)
    const raw = this.cursors.require(me.id, cursor)
    let after: { updatedAt: Date; id: string } | undefined
    if (raw) { const [t, id] = raw.split('|'); after = { updatedAt: new Date(t), id } }
    if (type !== undefined && !PROJECT_TYPES.includes(type as ProjectTypeName)) throw badRequest('Unknown project type.')
    const rows = await this.projects.listMine(me, { after, take, type: type as ProjectTypeName | undefined, role: role === 'owner' || role === 'member' ? role : undefined })
    const page = rows.slice(0, take)
    const last = page[page.length - 1]
    return {
      items: page.map((p) => projectView(p, p.ownerId === me.id ? 'owner' : p.members.find((m) => m.userId === me.id)?.permission ?? 'viewer')),
      nextCursor: rows.length > take ? this.cursors.encode(me.id, `${last.updatedAt.toISOString()}|${last.id}`) : null,
    }
  }

  @Post()
  async create(@Me() me: CurrentUser, @Body() dto: ProjectCreateDto) {
    return projectView(await this.projects.create(me, dto), 'owner')
  }

  @Get(':projectId')
  async get(@Me() me: CurrentUser, @Param('projectId') id: string, @Res({ passthrough: true }) res: Response) {
    const { project, permission } = await this.projects.load(me, id)
    res.setHeader('ETag', `"${project.revision}"`)
    return projectView(project, permission)
  }

  @Patch(':projectId')
  update(@Me() me: CurrentUser, @Param('projectId') id: string, @Body() dto: ProjectPatchDto) {
    return this.projects.update(me, id, dto)
  }

  @HttpCode(204)
  @Delete(':projectId')
  async remove(@Me() me: CurrentUser, @Param('projectId') id: string): Promise<void> {
    await this.projects.remove(me, id)
  }

  @Get(':projectId/content')
  async content(@Me() me: CurrentUser, @Param('projectId') id: string, @Res({ passthrough: true }) res: Response) {
    const c = await this.projects.content(me, id)
    res.setHeader('ETag', `"${c.revision}"`)
    return { revision: c.revision, updatedAt: c.updatedAt.toISOString(), content: c.document }
  }

  /** Autosave / save: no version is created. Send If-Match with the revision the change is based on. */
  @Put(':projectId/content')
  async saveContent(@Me() me: CurrentUser, @Param('projectId') id: string, @Body() dto: ContentDto, @Headers('if-match') match?: string) {
    const revision = await this.projects.saveContent(me, id, dto.content, ifMatch(match))
    return { revision, updatedAt: new Date().toISOString() }
  }

  @Post(':projectId/duplicate')
  async duplicate(@Me() me: CurrentUser, @Param('projectId') id: string) {
    return projectView(await this.projects.duplicate(me, id), 'owner')
  }

  @HttpCode(204)
  @Put(':projectId/members/:userId')
  async share(@Me() me: CurrentUser, @Param('projectId') id: string, @Param('userId') userId: string, @Body() dto: MemberDto): Promise<void> {
    await this.projects.share(me, id, userId, dto.permission)
  }

  @HttpCode(204)
  @Delete(':projectId/members/:userId')
  async unshare(@Me() me: CurrentUser, @Param('projectId') id: string, @Param('userId') userId: string): Promise<void> {
    await this.projects.unshare(me, id, userId)
  }

  @Get(':projectId/versions')
  async versions(@Me() me: CurrentUser, @Param('projectId') id: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const take = clampLimit(limit, 20, 100)
    const raw = this.cursors.require(me.id, cursor)
    const rows = await this.projects.listVersions(me, id, { beforeNumber: raw ? Number(raw) : undefined, take })
    const page = rows.slice(0, take)
    return { items: page.map((v) => versionView(v)), nextCursor: rows.length > take ? this.cursors.encode(me.id, String(page[page.length - 1].number)) : null }
  }

  @Post(':projectId/versions')
  async checkpoint(@Me() me: CurrentUser, @Param('projectId') id: string, @Body() dto: CheckpointDto) {
    return versionView(await this.projects.checkpoint(me, id, dto.label))
  }

  @Get(':projectId/versions/:versionId')
  async version(@Me() me: CurrentUser, @Param('projectId') id: string, @Param('versionId') versionId: string) {
    return versionView(await this.projects.getVersion(me, id, versionId), true)
  }

  @HttpCode(200)
  @Post(':projectId/versions/:versionId/restore')
  restore(@Me() me: CurrentUser, @Param('projectId') id: string, @Param('versionId') versionId: string, @Headers('if-match') match?: string) {
    return this.projects.restore(me, id, versionId, ifMatch(match))
  }
}

@Module({ controllers: [ProjectsController], providers: [ProjectsService], exports: [ProjectsService] })
export class ProjectsModule {}

