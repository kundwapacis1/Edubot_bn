// One stored shape for every challenge's progress (ADR-014, challenge-contract.md). The client judges challenges from
// real simulator evidence; the server stores what was earned, merges copies from several devices, and caps XP with the
// catalog of the client's own challenge definitions (contracts/catalog.json).
import { Body, Controller, Get, Injectable, Module, Param, Put, Query, type OnModuleInit } from '@nestjs/common'
import { ApiBearerAuth, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsBoolean, IsDateString, IsInt, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator'
import type { ChallengeArea, ChallengeProgress } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { badRequest, notFound, unprocessable } from '../common/errors'
import { currentLearnerWhere } from '../common/lifecycle'
import { clampLimit, newId } from '../common/util'
import { PrismaService } from '../prisma/prisma.service'
import { ProjectsModule } from '../projects/projects.controller'
import { ProjectsService } from '../projects/projects.service'
import { ProgressModule } from '../progress/progress.module'
import { ProgressService } from '../progress/progress.module'
import { EntitySyncRegistry } from '../sync/entity-sync'
import { FeedService } from '../sync/feed.service'
import catalog from '../contracts/catalog.json'

const AREAS: ChallengeArea[] = ['ai', 'iot', 'robotics', 'project']
/** Guided challenges whose XP the server caps from the client's own definitions (robotics: Phase 3.3). */
type GuidedArea = 'ai' | 'iot' | 'robotics'
const CATALOG = catalog.challenges as Record<GuidedArea, Record<string, number>>
const isGuided = (area: ChallengeArea): area is GuidedArea => area === 'ai' || area === 'iot' || area === 'robotics'

export class ProgressMergeDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(4, 80) projectId?: string
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) attempts?: number
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) hintsShown?: number
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) secondsTried?: number
  @ApiPropertyOptional() @IsOptional() @IsDateString() completedAt?: string
  @ApiPropertyOptional() @IsOptional() @IsBoolean() completionTimeUnknown?: boolean
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) bestSeconds?: number
  @ApiPropertyOptional({ description: 'XP the client says it gave; capped by the catalog, given at most once' }) @IsOptional() @IsInt() @Min(0) xpAwarded?: number
}

/** The id other devices know this progress by: area|challenge|project (project is empty outside project challenges). */
export const syncId = (c: Pick<ChallengeProgress, 'area' | 'challengeId' | 'projectKey'>) => `${c.area}|${c.challengeId}|${c.projectKey}`

export function progressView(c: ChallengeProgress) {
  return {
    area: c.area, challengeId: c.challengeId, projectId: c.projectId,
    status: c.firstCompletedAt ? 'completed' : c.attempts > 0 || c.hintsShown > 0 ? 'in_progress' : 'not_started',
    attempts: c.attempts, hintsShown: c.hintsShown, secondsTried: c.secondsTried, firstCompletedAt: c.firstCompletedAt?.toISOString() ?? null,
    completionTimeUnknown: c.completionTimeUnknown, bestSeconds: c.bestSeconds, xpAwarded: c.xpAwarded, lastActivityAt: c.lastActivityAt.toISOString(), revision: c.revision,
  }
}

@Injectable()
export class ChallengesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly progress: ProgressService,
    private readonly registry: EntitySyncRegistry,
    private readonly feed: FeedService,
  ) {}

  onModuleInit(): void {
    this.registry.register('challengeProgress', {
      push: async (me, op) => {
        const p = (op.payload ?? {}) as { area?: string; challengeId?: string; projectId?: string; attempts?: number; hintsShown?: number; secondsTried?: number; firstCompletedAt?: number | string; completionTimeUnknown?: boolean; bestSeconds?: number; xpAwarded?: number }
        if (!p.area || !p.challengeId) return { opId: op.opId, status: 'rejected', error: { code: 'bad_request', message: 'Challenge progress needs an area and a challenge.' } }
        const first = p.firstCompletedAt === undefined ? undefined : new Date(p.firstCompletedAt).toISOString()
        await this.merge(me, p.area as ChallengeArea, p.challengeId, { projectId: p.projectId, attempts: p.attempts, hintsShown: p.hintsShown, secondsTried: p.secondsTried, completedAt: first, completionTimeUnknown: p.completionTimeUnknown, bestSeconds: p.bestSeconds, xpAwarded: p.xpAwarded })
        return { opId: op.opId, status: 'applied', revision: 1 }
      },
      snapshot: async (me) => (await this.prisma.challengeProgress.findMany({ where: { userId: me.id } })).map((c) => ({ entity: 'challengeProgress', entityId: syncId(c), action: 'upsert' as const, revision: c.revision, data: progressView(c) })),
      load: async (me, entityId) => {
        const [area, challengeId, projectKey = ''] = entityId.split('|')
        if (!AREAS.includes(area as ChallengeArea) || !challengeId) return null
        const c = await this.prisma.challengeProgress.findUnique({ where: { userId_area_challengeId_projectKey: { userId: me.id, area: area as ChallengeArea, challengeId, projectKey } } })
        return c ? { entity: 'challengeProgress', entityId, action: 'upsert', revision: c.revision, data: progressView(c) } : null
      },
    })
  }

  /** Merge (challenge-contract.md §4): max counters, earliest completion, best time, XP once and capped. */
  async merge(me: CurrentUser, area: ChallengeArea, challengeId: string, dto: ProgressMergeDto) {
    if (!AREAS.includes(area)) throw badRequest('Unknown challenge area.')
    let projectKey = ''
    if (area === 'project') {
      if (!dto.projectId) throw badRequest('A project challenge needs its project.')
      const { permission } = await this.projects.load(me, dto.projectId)
      if (permission !== 'owner' && permission !== 'editor') throw notFound('That project')
      projectKey = dto.projectId
    }
    let maxXp = 0
    if (isGuided(area)) {
      const known = CATALOG[area][challengeId]
      if (known === undefined) throw unprocessable('validation_failed', 'That challenge does not exist.')
      maxXp = known
    }
    const prev = await this.prisma.challengeProgress.findUnique({ where: { userId_area_challengeId_projectKey: { userId: me.id, area, challengeId, projectKey } } })
    const completedAt = dto.completedAt ? new Date(dto.completedAt) : null
    const earliest = [prev?.firstCompletedAt ?? null, completedAt].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null
    const best = [prev?.bestSeconds ?? null, dto.bestSeconds ?? null].filter((x): x is number => x !== null)
    const xp = earliest ? Math.max(prev?.xpAwarded ?? 0, Math.min(dto.xpAwarded ?? 0, maxXp)) : prev?.xpAwarded ?? 0
    const data = {
      attempts: Math.max(prev?.attempts ?? 0, dto.attempts ?? 0),
      hintsShown: Math.max(prev?.hintsShown ?? 0, dto.hintsShown ?? 0),
      secondsTried: Math.max(prev?.secondsTried ?? 0, dto.secondsTried ?? 0),
      firstCompletedAt: earliest,
      completionTimeUnknown: earliest ? (prev?.firstCompletedAt && prev.firstCompletedAt.getTime() === earliest.getTime() ? prev.completionTimeUnknown : !!dto.completionTimeUnknown) : false,
      bestSeconds: best.length ? Math.min(...best) : null,
      xpAwarded: xp,
      lastActivityAt: new Date(),
    }
    const row = await this.prisma.$transaction(async (t) => {
      const r = prev
        ? await t.challengeProgress.update({ where: { id: prev.id }, data: { ...data, revision: { increment: 1 } } })
        : await t.challengeProgress.create({ data: { id: newId('cp'), userId: me.id, area, challengeId, projectKey, projectId: dto.projectId ?? null, ...data } })
      await this.feed.record(t, { entity: 'challengeProgress', entityId: syncId(r), action: 'upsert', revision: r.revision, userIds: [me.id] })
      return r
    })
    if (area === 'ai' && earliest) await this.progress.evaluate(me)
    return progressView(row)
  }
}

@ApiTags('challenges')
@ApiBearerAuth()
@Controller()
export class ChallengesController {
  constructor(private readonly svc: ChallengesService, private readonly prisma: PrismaService, private readonly access: AccessService) {}

  @Get('challenges/progress')
  async mine(@Me() me: CurrentUser, @Query('area') area?: ChallengeArea, @Query('projectId') projectId?: string, @Query('limit') limit?: string) {
    if (area && !AREAS.includes(area)) throw badRequest('Unknown challenge area.')
    const rows = await this.prisma.challengeProgress.findMany({ where: { userId: me.id, ...(area ? { area } : {}), ...(projectId ? { projectId } : {}) }, orderBy: { lastActivityAt: 'desc' }, take: clampLimit(limit, 200, 500) })
    return { items: rows.map(progressView), nextCursor: null }
  }

  @Put('challenges/progress/:area/:challengeId')
  merge(@Me() me: CurrentUser, @Param('area') area: ChallengeArea, @Param('challengeId') challengeId: string, @Body() dto: ProgressMergeDto) {
    if (challengeId.length > 60) throw badRequest('Challenge id too long.')
    return this.svc.merge(me, area, challengeId, dto)
  }

  /**
   * Teachers: the challenge progress of the class's learners that belongs to their teaching — guided AI, IoT and robotics
   * challenges, and project challenges only on projects of THIS class (assignment work). Challenges on a learner's personal
   * projects are not included (phase-3-plan.md §11). Paged by `cursor` (the last row's id); nothing is cut off silently.
   */
  @Get('classes/:classId/challenge-progress')
  async forClass(@Me() me: CurrentUser, @Param('classId') classId: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    const { cls } = await this.access.staffViewClass(me, classId)
    // The class's current learners (shared rule, common/lifecycle.ts); a promoted staff member's records stay theirs.
    const roster = await this.prisma.enrollment.findMany({ where: { classId, ...currentLearnerWhere(cls.organizationId) }, select: { userId: true } })
    const userIds = roster.map((r) => r.userId)
    const classProjects = await this.prisma.project.findMany({ where: { classId, ownerId: { in: userIds }, deletedAt: null }, select: { id: true } })
    const take = clampLimit(limit, 200, 500)
    const rows = await this.prisma.challengeProgress.findMany({
      where: { userId: { in: userIds }, OR: [{ area: { in: ['ai', 'iot', 'robotics'] } }, { area: 'project', projectId: { in: classProjects.map((p) => p.id) } }] },
      orderBy: { id: 'asc' },
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    const page = rows.slice(0, take)
    return { items: page.map((r) => ({ userId: r.userId, ...progressView(r) })), nextCursor: rows.length > take ? page[page.length - 1].id : null }
  }
}

@Module({ imports: [ProjectsModule, ProgressModule], controllers: [ChallengesController], providers: [ChallengesService] })
export class ChallengesModule {}
