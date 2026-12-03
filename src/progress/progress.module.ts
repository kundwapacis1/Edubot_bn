// Progress and achievements (progress-contract.md, ADR-019). Stored: lesson results, activity days, earned badges.
// Derived (never stored as truth): XP and streak. The rules are the client's lib/progress/xp.ts and lib/achievements,
// ported here; the catalog of challenges and units comes from the client (contracts/catalog.json).
import { Body, Controller, Get, Headers, Injectable, Module, Param, Put, Query, type OnModuleInit } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator'
import type { LessonProgress, Mastery } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { badRequest, unprocessable } from '../common/errors'
import { currentLearnerWhere, qualifiesAsLearner } from '../common/lifecycle'
import { PrismaService } from '../prisma/prisma.service'
import { AuditService } from '../audit/audit.service'
import { EntitySyncRegistry } from '../sync/entity-sync'
import { FeedService } from '../sync/feed.service'
import catalog from '../contracts/catalog.json'
import { assignmentStatuses } from '../assignments/statuses'

export const XP_RULES = { complete: 20, perCorrect: 5, reflection: 10 } as const
export const xpFor = (correct: number, reflection?: string | null) =>
  XP_RULES.complete + Math.max(0, Math.floor(correct)) * XP_RULES.perCorrect + (reflection && reflection.trim().length >= 10 ? XP_RULES.reflection : 0)
export function masteryFromScore(correct: number, total: number): Mastery {
  if (total === 0) return 'developing'
  const r = correct / total
  return r === 1 ? 'proficient' : r >= 0.5 ? 'developing' : 'emerging'
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const dayNumber = (d: string) => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000)
function today(timeZone: string | null): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}
export function streakOf(days: string[], todayKey: string): number {
  const set = new Set(days.map(dayNumber))
  const t = dayNumber(todayKey)
  let cursor = set.has(t) ? t : t - 1
  let n = 0
  while (set.has(cursor)) { n++; cursor-- }
  return n
}

/** Days of activity read to compute a streak (GET /progress/me and the class report read the same window). */
export const STREAK_WINDOW_DAYS = 400
const streakSince = () => new Date(Date.now() - STREAK_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)

export type XpSources = { lessons: number; ai: number; iot: number; robotics: number }
const GUIDED = ['ai', 'iot', 'robotics'] as const

/**
 * The one XP formula (progress-contract.md; client: lib/progress/learnerProgress.ts deriveXp): lesson XP + every challenge
 * row's xpAwarded. Project challenges are capped at 0 XP by the catalog, so they count in the total as 0 and have no source.
 * Used by GET /progress/me and the teacher's class report, so both always show the same number.
 */
export function xpBySource(lessonXp: number, challenges: readonly { area: string; xpAwarded: number }[]): { total: number; sources: XpSources } {
  const sources: XpSources = { lessons: lessonXp, ai: 0, iot: 0, robotics: 0 }
  for (const c of challenges) if ((GUIDED as readonly string[]).includes(c.area)) sources[c.area as (typeof GUIDED)[number]] += c.xpAwarded
  return { total: lessonXp + challenges.reduce((s, c) => s + c.xpAwarded, 0), sources }
}

export class LessonAttemptDto {
  @ApiProperty() @IsInt() @Min(0) correct!: number
  @ApiProperty() @IsInt() @Min(0) total!: number
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) reflection?: string
}

type Rule = { kind: string; count?: number; days?: number; check?: string }
const RULES = catalog.achievements as { key: string; rule: Rule }[]
const UNITS = catalog.units as Record<string, { grade: string; capstone: boolean; responsibleAi: boolean }>
const UNITS_BY_GRADE = Object.entries(UNITS).reduce<Record<string, string[]>>((acc, [id, u]) => { (acc[u.grade] ??= []).push(id); return acc }, {})
/** Rules the server cannot judge from its own data (they read the learner's page or editor use): accepted as audited claims. */
const CLAIM_ONLY = new Set(['visitedEditor', 'project'])

@Injectable()
export class ProgressService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly registry: EntitySyncRegistry,
    private readonly feed: FeedService,
  ) {}

  onModuleInit(): void {
    this.registry.register('lessonProgress', {
      push: async (me, op) => {
        const p = (op.payload ?? {}) as { unitId?: string; correct?: number; total?: number; reflection?: string; attempts?: number }
        const unitId = p.unitId ?? op.entityId
        if (typeof p.correct !== 'number' || typeof p.total !== 'number') return { opId: op.opId, status: 'rejected', error: { code: 'bad_request', message: 'A lesson result needs correct and total.' } }
        await this.recordLesson(me, unitId, { correct: p.correct, total: p.total, reflection: p.reflection }, p.attempts)
        return { opId: op.opId, status: 'applied', revision: 1 }
      },
      snapshot: async (me) => (await this.prisma.lessonProgress.findMany({ where: { userId: me.id } })).map((l) => ({ entity: 'lessonProgress', entityId: l.unitId, action: 'upsert' as const, revision: 1, data: this.lessonView(l) })),
      load: async (me, unitId) => {
        const l = await this.prisma.lessonProgress.findUnique({ where: { userId_unitId: { userId: me.id, unitId } } })
        return l ? { entity: 'lessonProgress', entityId: unitId, action: 'upsert', revision: 1, data: this.lessonView(l) } : null
      },
    })
    this.registry.register('activityDay', {
      push: async (me, op) => {
        await this.markDay(me, op.entityId)
        return { opId: op.opId, status: 'applied', revision: 1 }
      },
      snapshot: async (me) => (await this.prisma.activityDay.findMany({ where: { userId: me.id } })).map((d) => ({ entity: 'activityDay', entityId: d.day, action: 'upsert' as const, revision: 1, data: { day: d.day } })),
      load: async (me, day) => ((await this.prisma.activityDay.findUnique({ where: { userId_day: { userId: me.id, day } } })) ? { entity: 'activityDay', entityId: day, action: 'upsert', revision: 1, data: { day } } : null),
    })
    this.registry.register('userAchievement', {
      push: async (me, op) => {
        await this.claimAchievement(me, op.entityId)
        return { opId: op.opId, status: 'applied', revision: 1 }
      },
      snapshot: async (me) => (await this.prisma.userAchievement.findMany({ where: { userId: me.id } })).map((a) => ({ entity: 'userAchievement', entityId: a.key, action: 'upsert' as const, revision: 1, data: { key: a.key, earnedAt: a.earnedAt.toISOString() } })),
      load: async (me, key) => {
        const a = await this.prisma.userAchievement.findUnique({ where: { userId_key: { userId: me.id, key } } })
        return a ? { entity: 'userAchievement', entityId: key, action: 'upsert', revision: 1, data: { key, earnedAt: a.earnedAt.toISOString() } } : null
      },
    })
  }

  lessonView(l: LessonProgress) {
    return { unitId: l.unitId, completedAt: l.completedAt.toISOString(), correct: l.correct, total: l.total, mastery: l.mastery, reflection: l.reflection, attempts: l.attempts, xp: l.xp }
  }

  /** Keep the best result; XP is recomputed here (a client's xp is never trusted). */
  async recordLesson(me: CurrentUser, unitId: string, attempt: { correct: number; total: number; reflection?: string }, clientAttempts?: number) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(unitId)) throw badRequest('Unknown lesson.')
    if (!UNITS[unitId]) throw unprocessable('validation_failed', 'That lesson does not exist.')
    const total = Math.max(0, Math.floor(attempt.total))
    const correctNow = Math.min(total, Math.max(0, Math.floor(attempt.correct)))
    const prev = await this.prisma.lessonProgress.findUnique({ where: { userId_unitId: { userId: me.id, unitId } } })
    const reflection = attempt.reflection?.trim() || prev?.reflection || null
    const correct = Math.max(correctNow, prev?.correct ?? 0)
    const xp = Math.max(xpFor(correct, reflection), prev?.xp ?? 0)
    const attempts = Math.max((prev?.attempts ?? 0) + (clientAttempts === undefined ? 1 : 0), clientAttempts ?? 0)
    const data = { completedAt: new Date(), correct, total: Math.max(total, prev?.total ?? 0), mastery: masteryFromScore(correct, Math.max(total, prev?.total ?? 0)), reflection, attempts, xp }
    const l = await this.prisma.$transaction(async (t) => {
      const row = await t.lessonProgress.upsert({ where: { userId_unitId: { userId: me.id, unitId } }, create: { userId: me.id, unitId, ...data }, update: data })
      await this.feed.record(t, { entity: 'lessonProgress', entityId: unitId, action: 'upsert', userIds: [me.id] })
      return row
    })
    await this.markDay(me, today(await this.timeZone(me.id)))
    await this.evaluate(me)
    return this.lessonView(l)
  }

  private async timeZone(userId: string) {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { timeZone: true } }))?.timeZone ?? null
  }

  /** A day of real activity (learner's calendar). Days in the future are refused (one day of slack for time zones). */
  async markDay(me: CurrentUser, day: string) {
    if (!DAY.test(day)) throw badRequest('A day looks like 2026-10-07.')
    if (dayNumber(day) > dayNumber(today('UTC')) + 1) throw unprocessable('validation_failed', 'That day is in the future.')
    if (!(await this.prisma.activityDay.findUnique({ where: { userId_day: { userId: me.id, day } } }))) {
      await this.prisma.$transaction(async (t) => {
        const r = await t.activityDay.createMany({ data: [{ userId: me.id, day }], skipDuplicates: true })
        if (r.count) await this.feed.record(t, { entity: 'activityDay', entityId: day, action: 'upsert', userIds: [me.id] })
      })
    }
    await this.evaluate(me)
  }

  /** Earn every badge whose rule holds on server data. Earned badges are never removed. */
  async evaluate(me: CurrentUser): Promise<string[]> {
    const [lessons, days, aiDone, earned] = await Promise.all([
      this.prisma.lessonProgress.findMany({ where: { userId: me.id } }),
      this.prisma.activityDay.findMany({ where: { userId: me.id } }),
      this.prisma.challengeProgress.count({ where: { userId: me.id, area: 'ai', firstCompletedAt: { not: null } } }),
      this.prisma.userAchievement.findMany({ where: { userId: me.id }, select: { key: true } }),
    ])
    const have = new Set(earned.map((e) => e.key))
    const done = new Set(lessons.map((l) => l.unitId))
    const streak = streakOf(days.map((d) => d.day), today(await this.timeZone(me.id)))
    const met = (r: Rule): boolean => {
      switch (r.kind) {
        case 'lessonsCompleted': return lessons.length >= (r.count ?? 1)
        case 'perfectLessons': return lessons.filter((l) => l.total > 0 && l.correct === l.total).length >= (r.count ?? 1)
        case 'streak': return streak >= (r.days ?? 1)
        case 'gradeComplete': return Object.values(UNITS_BY_GRADE).some((ids) => ids.length > 0 && ids.every((id) => done.has(id)))
        case 'responsibleAiLessons': return lessons.filter((l) => UNITS[l.unitId]?.responsibleAi).length >= (r.count ?? 1)
        case 'capstone': return lessons.some((l) => UNITS[l.unitId]?.capstone)
        case 'aiChallenges': return aiDone >= (r.count ?? 1)
        default: return false
      }
    }
    const newly = RULES.filter((d) => !have.has(d.key) && !CLAIM_ONLY.has(d.rule.kind) && met(d.rule)).map((d) => d.key)
    for (const key of newly) await this.earn(me, key)
    return newly
  }

  /** Store an earned badge (once) and tell the user's other devices. */
  private async earn(me: CurrentUser, key: string): Promise<boolean> {
    return this.prisma.$transaction(async (t) => {
      const r = await t.userAchievement.createMany({ data: [{ userId: me.id, key }], skipDuplicates: true })
      if (r.count) await this.feed.record(t, { entity: 'userAchievement', entityId: key, action: 'upsert', userIds: [me.id] })
      return r.count > 0
    })
  }

  /** A claim the server can verify is checked; one it cannot (it reads the learner's page) is accepted and audited. */
  async claimAchievement(me: CurrentUser, key: string) {
    const def = RULES.find((d) => d.key === key)
    if (!def) throw unprocessable('validation_failed', 'Unknown achievement.')
    if (!CLAIM_ONLY.has(def.rule.kind)) {
      await this.evaluate(me) // earned only if the rule really holds
      return
    }
    if (await this.earn(me, key)) await this.audit.record({ actorId: me.id, action: 'achievement.claimed', entity: 'achievement', entityId: key })
  }

  async summary(me: CurrentUser) {
    const [lessons, days, achievements, challenges] = await Promise.all([
      this.prisma.lessonProgress.findMany({ where: { userId: me.id }, orderBy: { unitId: 'asc' } }),
      this.prisma.activityDay.findMany({ where: { userId: me.id, day: { gte: streakSince() } }, orderBy: { day: 'desc' } }),
      this.prisma.userAchievement.findMany({ where: { userId: me.id }, orderBy: { earnedAt: 'asc' } }),
      this.prisma.challengeProgress.findMany({ where: { userId: me.id } }),
    ])
    const bySource = xpBySource(lessons.reduce((s, l) => s + l.xp, 0), challenges)
    return {
      xp: bySource.total,
      xpBySource: bySource.sources,
      streak: streakOf(days.map((d) => d.day), today(await this.timeZone(me.id))),
      lessons: lessons.map((l) => this.lessonView(l)),
      activityDays: days.slice(0, 120).map((d) => d.day),
      achievements: achievements.map((a) => ({ key: a.key, earnedAt: a.earnedAt.toISOString() })),
      challenges: { completed: challenges.filter((c) => c.firstCompletedAt).length, inProgress: challenges.filter((c) => !c.firstCompletedAt && (c.attempts > 0 || c.hintsShown > 0)).length },
    }
  }
}

function groupMap<T, V>(rows: readonly T[], key: (r: T) => string, value: (r: T) => V): Map<string, V[]> {
  const out = new Map<string, V[]>()
  for (const r of rows) {
    const k = key(r)
    const list = out.get(k)
    if (list) list.push(value(r))
    else out.set(k, [value(r)])
  }
  return out
}

@ApiTags('progress')
@ApiBearerAuth()
@Controller()
export class ProgressController {
  constructor(private readonly svc: ProgressService, private readonly prisma: PrismaService, private readonly access: AccessService) {}

  @Get('progress/me')
  me(@Me() me: CurrentUser) {
    return this.svc.summary(me)
  }

  /** Record a lesson attempt. Repeats with the same Idempotency-Key count once. */
  @Put('progress/lessons/:unitId')
  async lesson(@Me() me: CurrentUser, @Param('unitId') unitId: string, @Body() dto: LessonAttemptDto, @Headers('idempotency-key') key?: string) {
    if (key) {
      const seen = await this.prisma.idempotencyKey.findUnique({ where: { userId_key: { userId: me.id, key: key.slice(0, 64) } } })
      if (seen) return seen.response
    }
    const out = await this.svc.recordLesson(me, unitId, dto)
    if (key) await this.prisma.idempotencyKey.create({ data: { userId: me.id, key: key.slice(0, 64), method: 'PUT', path: `/progress/lessons/${unitId}`, status: 200, response: out } }).catch(() => undefined)
    return out
  }

  @Put('progress/activity-days/:day')
  async day(@Me() me: CurrentUser, @Param('day') day: string) {
    await this.svc.markDay(me, day)
    return { day }
  }

  /**
   * Teachers: the learning facts of the students of a class — lessons, XP by source (the same formula as each learner's
   * GET /progress/me), guided challenges completed per area, streak, badge count, the last recorded activity day, when
   * they joined, and their status on each active (not archived) assignment. Only what the server has received: work still
   * waiting on a learner's device is not included. Facts only: the teacher's app decides what needs follow-up
   * (phase-3-plan.md §7, decision D3); nothing is scored, ranked or stored about the learner here.
   */
  @Get('classes/:classId/progress')
  async forClass(@Me() me: CurrentUser, @Param('classId') classId: string, @Query('limit') limit?: string, @Query('include') include?: string) {
    const { cls } = await this.access.staffViewClass(me, classId)
    // Phase 5.3 WP-6 (D5.3-3): `include=former` adds the history — learners whose enrollment here ended (`former`, with
    // leftAt) and people whose enrollment is still open but who are now staff of the organization (`staff`: promoted,
    // never "former", their enrollment untouched). By default the report is the current learners only (the shared
    // current-learner rule, common/lifecycle.ts).
    const withFormer = include === 'former'
    const roster = await this.prisma.enrollment.findMany({
      where: { classId, ...(withFormer ? {} : currentLearnerWhere(cls.organizationId)) },
      include: { user: { select: { displayName: true, timeZone: true, role: true, memberships: { where: { organizationId: cls.organizationId }, select: { role: true } } } } },
      orderBy: { createdAt: 'asc' }, take: Math.min(Number(limit) || 200, 500),
    })
    const userIds = roster.map((e) => e.userId)
    // Streaks need the recent days only (the same window as GET /progress/me).
    const since = streakSince()
    const [lessons, lastDays, recentDays, challengeXp, completed, badges, assignments] = await Promise.all([
      this.prisma.lessonProgress.groupBy({ by: ['userId'], where: { userId: { in: userIds } }, _count: { _all: true }, _sum: { xp: true } }),
      this.prisma.activityDay.groupBy({ by: ['userId'], where: { userId: { in: userIds } }, _max: { day: true } }),
      this.prisma.activityDay.findMany({ where: { userId: { in: userIds }, day: { gte: since } }, select: { userId: true, day: true } }),
      this.prisma.challengeProgress.groupBy({ by: ['userId', 'area'], where: { userId: { in: userIds } }, _sum: { xpAwarded: true } }),
      this.prisma.challengeProgress.groupBy({ by: ['userId', 'area'], where: { userId: { in: userIds }, area: { in: [...GUIDED] }, firstCompletedAt: { not: null } }, _count: { _all: true } }),
      this.prisma.userAchievement.groupBy({ by: ['userId'], where: { userId: { in: userIds } }, _count: { _all: true } }),
      this.prisma.assignment.findMany({ where: { classId, archivedAt: null }, select: { id: true } }),
    ])
    const statuses = await assignmentStatuses(this.prisma, userIds, assignments.map((a) => a.id))
    const lessonsOf = new Map(lessons.map((l) => [l.userId, l]))
    const lastDayOf = new Map(lastDays.map((d) => [d.userId, d._max.day]))
    const daysOf = groupMap(recentDays, (d) => d.userId, (d) => d.day)
    const challengesOf = groupMap(challengeXp, (c) => c.userId, (c) => ({ area: c.area, xpAwarded: c._sum.xpAwarded ?? 0 }))
    const completedOf = groupMap(completed, (c) => c.userId, (c) => [c.area, c._count._all] as const)
    const badgesOf = new Map(badges.map((b) => [b.userId, b._count._all]))
    const items = roster.map((e) => {
      const lessonXp = lessonsOf.get(e.userId)?._sum.xp ?? 0
      const xp = xpBySource(lessonXp, challengesOf.get(e.userId) ?? [])
      const done = Object.fromEntries(completedOf.get(e.userId) ?? [])
      return {
        userId: e.userId,
        displayName: e.user.displayName,
        lessonsCompleted: lessonsOf.get(e.userId)?._count._all ?? 0,
        xpFromLessons: lessonXp,
        xp: xp.total,
        xpBySource: xp.sources,
        challengesCompleted: { ai: done.ai ?? 0, iot: done.iot ?? 0, robotics: done.robotics ?? 0 },
        streak: streakOf(daysOf.get(e.userId) ?? [], today(e.user.timeZone)),
        badges: badgesOf.get(e.userId) ?? 0,
        enrolledAt: e.createdAt.toISOString(),
        membership: e.leftAt ? 'former' as const : qualifiesAsLearner(e.user.memberships[0]?.role, e.user.role) ? 'current' as const : 'staff' as const,
        leftAt: e.leftAt?.toISOString() ?? null,
        /** YYYY-MM-DD in the learner's time zone, or null when no activity was ever recorded. */
        lastActiveDay: lastDayOf.get(e.userId) ?? null,
        assignments: assignments.map((a) => ({ assignmentId: a.id, status: statuses.get(`${e.userId}|${a.id}`) ?? 'not_started' })),
      }
    })
    return { items, nextCursor: null, generatedAt: new Date().toISOString() }
  }
}

@Module({ controllers: [ProgressController], providers: [ProgressService], exports: [ProgressService] })
export class ProgressModule {}
