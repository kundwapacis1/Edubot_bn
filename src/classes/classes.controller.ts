// Classes, enrollment and teacher-created learner accounts (classroom-contract.md §3).
import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, Query } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { RateLimit } from '../common/rateLimit'
import { Type } from 'class-transformer'
import { ArrayMaxSize, ArrayMinSize, IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Matches, MaxLength, Min, ValidateNested } from 'class-validator'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { Prisma, type ClassRoom, type Organization, type User } from '@prisma/client'
import { IMPORT_LIMITS, ImportFileError, nameKey, validateLearnerFile, type ImportPreview, type RowIssue } from './learnerImport'
import { Me, type CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { conflict, forbidden, notFound, unprocessable } from '../common/errors'
import { STAFF_ACCOUNT_ROLES, classArchived, currentLearnerWhere, isUniqueViolation as isP2002, lockActiveClass, lockClass, lockLearner, staffCannotEnroll, staleRevision } from '../common/lifecycle'
import { clampLimit, Cursors, newId } from '../common/util'
import { lockOrganizationStaff } from '../common/staffLock'
import { PrismaService } from '../prisma/prisma.service'
import { AuditService, type LifecycleAction } from '../audit/audit.service'
import { AuthService, publicUser } from '../auth/auth.service'
import { AuthModule } from '../auth/auth.controller'
import { CredentialsService } from '../auth/credentials.service'
import { USERNAME } from '../auth/auth.dto'
import { loadConfig } from '../config/config'

/** No 0/O/1/I: easy to read aloud and to type on a classroom board. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const code = () => Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]).join('')

export class ClassCreateDto {
  @ApiProperty() @IsString() @Length(4, 80) organizationId!: string
  @ApiProperty() @IsString() @Length(1, 80) name!: string
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 20) grade?: string
}
export class ClassPatchDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) name?: string
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 20) grade?: string
  @ApiPropertyOptional() @IsOptional() @IsBoolean() archived?: boolean
  @ApiPropertyOptional() @IsOptional() @IsBoolean() joinCodeEnabled?: boolean
  @ApiPropertyOptional() @IsOptional() @IsBoolean() classroomSignInEnabled?: boolean
  /** Optimistic concurrency (Phase 5.3 WP-2): when sent and not the class's current revision → 409 stale_revision. */
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) expectedRevision?: number
}
export class TransferDto {
  @ApiProperty({ description: 'The class to move the learner to (same organization)' }) @IsString() @Length(4, 80) toClassId!: string
}
export class JoinDto {
  @ApiProperty() @IsString() @Length(4, 12) code!: string
}
export class TeacherAddDto {
  @ApiProperty() @IsString() @Length(4, 80) userId!: string
}
export class LearnerDto {
  @ApiProperty() @IsString() @Length(1, 60) displayName!: string
  @ApiPropertyOptional() @IsOptional() @Matches(USERNAME) username?: string
}
export class StudentsCreateDto {
  @ApiProperty({ type: [LearnerDto] }) @ValidateNested({ each: true }) @Type(() => LearnerDto) @ArrayMinSize(1) @ArrayMaxSize(60) learners!: LearnerDto[]
  @ApiPropertyOptional({ enum: ['pin', 'password'] }) @IsOptional() @IsIn(['pin', 'password']) credential?: 'pin' | 'password'
  @ApiPropertyOptional() @IsOptional() @IsBoolean() confirmDuplicates?: boolean
}

export class ImportPreviewDto {
  @ApiProperty({ description: `CSV text with a header row and a "name" column (optional "username"); at most ${IMPORT_LIMITS.maxBytes} bytes` })
  @IsString() @MaxLength(IMPORT_LIMITS.maxBytes) csv!: string
}
export class ImportDto extends ImportPreviewDto {
  @ApiProperty({ description: 'Client-chosen key for this import; a retry with the same key never creates the learners twice' })
  @Matches(/^[A-Za-z0-9_-]{8,64}$/) importKey!: string
  @ApiPropertyOptional({ description: 'Also create rows whose name is already in the class' }) @IsOptional() @IsBoolean() includeDuplicates?: boolean
}

type ImportedRow = { line: number; displayName: string; issues: RowIssue[] }
/** What the import keeps under its key (24 h, then removed by RetentionService): never a credential. */
interface StoredImport {
  fileHash: string
  summary: {
    counts: { total: number; created: number; skipped: number; failed: number }
    created: { line: number; userId: string; displayName: string; username: string }[]
    skipped: ImportedRow[]
    failed: ImportedRow[]
  }
}

function isUniqueViolation(err: unknown, field?: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false
  if (!field) return true
  const target = (err.meta as { target?: unknown } | undefined)?.target
  return Array.isArray(target) ? target.includes(field) : String(target ?? '').includes(field)
}

function classView(c: ClassRoom & { organization?: Organization }, teacherIds: string[], showCode: boolean) {
  return {
    id: c.id, organizationId: c.organizationId, name: c.name, grade: c.grade, teacherIds,
    ...(showCode ? { joinCode: c.joinCode } : {}),
    joinCodeEnabled: c.joinCodeEnabled, classroomSignInEnabled: c.classroomSignInEnabled, revision: c.revision,
    archivedAt: c.archivedAt?.toISOString() ?? null, createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString(),
  }
}

/**
 * The lifecycle events a class change produces (Phase 5.3 WP-1): one per setting that really changes. Asking for the
 * state the class is already in records nothing. Renaming and the grade are not lifecycle events.
 */
export function classSettingEvents(before: Pick<ClassRoom, 'archivedAt' | 'joinCodeEnabled' | 'classroomSignInEnabled'>, dto: ClassPatchDto): LifecycleAction[] {
  const out: LifecycleAction[] = []
  if (dto.archived === true && !before.archivedAt) out.push('class.archived')
  if (dto.archived === false && before.archivedAt) out.push('class.restored')
  if (dto.joinCodeEnabled !== undefined && dto.joinCodeEnabled !== before.joinCodeEnabled) out.push(dto.joinCodeEnabled ? 'class.join_code_enabled' : 'class.join_code_disabled')
  if (dto.classroomSignInEnabled !== undefined && dto.classroomSignInEnabled !== before.classroomSignInEnabled) out.push(dto.classroomSignInEnabled ? 'class.sign_in_enabled' : 'class.sign_in_disabled')
  return out
}

const slug = (name: string) => name.normalize('NFKD').replace(/[^\w]+/g, '').toLowerCase().slice(0, 20) || 'learner'

@ApiTags('classes')
@ApiBearerAuth()
@Controller('classes')
export class ClassesController {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly credentials: CredentialsService,
    private readonly auth: AuthService,
  ) {}

  private async teacherIds(classId: string): Promise<string[]> {
    return (await this.prisma.classTeacher.findMany({ where: { classId }, orderBy: { addedAt: 'asc' } })).map((t) => t.userId)
  }

  private async uniqueCode(): Promise<string> {
    for (;;) {
      const c = code()
      if (!(await this.prisma.classRoom.findUnique({ where: { joinCode: c } }))) return c
    }
  }

  @Get()
  async mine(@Me() me: CurrentUser) {
    // Learner classes: only where the caller is still a current learner (same rule as classAccess). An enrollment kept as
    // history after a promotion to staff is not a class they can open as a learner, so it is not listed as one — the app
    // loads every listed class, and one it cannot open would fail the whole list (Phase 5.3 final remediation).
    const [taught, enrolled] = await Promise.all([
      this.prisma.classTeacher.findMany({ where: { userId: me.id }, include: { classroom: { include: { organization: true } } } }),
      STAFF_ACCOUNT_ROLES.has(me.role)
        ? Promise.resolve([])
        : this.prisma.enrollment.findMany({ where: { userId: me.id, leftAt: null, classroom: { organization: { memberships: { some: { userId: me.id, role: 'student' } } } } }, include: { classroom: { include: { organization: true } } } }),
    ])
    // archivedAt is included (Phase 5.3): an archived class is still listed, marked, so the app can show it as history.
    const view = (c: ClassRoom & { organization: Organization }, relation: 'teacher' | 'student') => ({
      id: c.id, name: c.name, grade: c.grade, relation, archivedAt: c.archivedAt?.toISOString() ?? null,
      organization: { id: c.organization.id, name: c.organization.name, type: c.organization.type },
    })
    return [...taught.map((t) => view(t.classroom, 'teacher')), ...enrolled.map((e) => view(e.classroom, 'student'))]
  }

  @Post()
  async create(@Me() me: CurrentUser, @Body() dto: ClassCreateDto) {
    const role = await this.access.viewOrg(me, dto.organizationId)
    if (role !== 'teacher' && role !== 'admin') throw forbidden('Only teachers and admins of this organization can create classes.')
    const cls = await this.prisma.classRoom.create({
      data: { id: newId('class'), organizationId: dto.organizationId, name: dto.name.trim(), grade: dto.grade?.trim() || null, joinCode: await this.uniqueCode(), teachers: { create: { userId: me.id } } },
    })
    await this.audit.record({ actorId: me.id, action: 'class.created', entity: 'class', entityId: cls.id, organizationId: cls.organizationId })
    return classView(cls, [me.id], true)
  }

  /**
   * Self-join with a code (an existing account). Joining twice is harmless: `joined: false` means "already enrolled".
   * Phase 5.3 WP-2: the whole decision runs under the learner's lock with the class row locked FOR SHARE, so simultaneous
   * joins of one learner are answered one after the other — exactly one `joined: true` (and one event), the others
   * `joined: false` — and a class archived, disabled or re-coded meanwhile refuses (404, like an unknown code).
   * Staff accounts never enroll as learners (D5.3-10): 409 staff_cannot_enroll. The class's own teacher still gets the
   * harmless `relation: 'teacher', joined: false` answer.
   */
  @RateLimit(10, 60_000)
  @HttpCode(200)
  @Post('join')
  async join(@Me() me: CurrentUser, @Body() dto: JoinDto) {
    const code = dto.code.trim().toUpperCase()
    const cls = await this.prisma.classRoom.findFirst({ where: { joinCode: code, joinCodeEnabled: true, archivedAt: null }, include: { organization: true } })
    if (!cls) throw notFound('A class with that code')
    const summary = { id: cls.id, name: cls.name, grade: cls.grade, relation: 'student' as const, organization: { id: cls.organization.id, name: cls.organization.name, type: cls.organization.type } }
    if (await this.prisma.classTeacher.findUnique({ where: { classId_userId: { classId: cls.id, userId: me.id } } })) return { class: { ...summary, relation: 'teacher' }, joined: false }
    if (STAFF_ACCOUNT_ROLES.has(me.role)) throw staffCannotEnroll()
    const attempt = () => this.prisma.$transaction(async (tx) => {
      await lockLearner(tx, me.id)
      const c = await lockClass(tx, cls.id, 'share')
      if (c.archivedAt || !c.joinCodeEnabled || c.joinCode !== code) throw notFound('A class with that code')
      const member = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: cls.organizationId, userId: me.id } } })
      if (member && member.role !== 'student') throw staffCannotEnroll()
      const existing = await tx.enrollment.findUnique({ where: { classId_userId: { classId: cls.id, userId: me.id } } })
      if (existing && !existing.leftAt) return false
      if (!member) await tx.membership.create({ data: { id: newId('mem'), organizationId: cls.organizationId, userId: me.id, role: 'student' } })
      const event = { actorId: me.id, entityId: me.id, relatedEntityId: cls.id, organizationId: cls.organizationId }
      if (existing) {
        await tx.enrollment.update({ where: { id: existing.id }, data: { leftAt: null } })
        await this.audit.recordLifecycle(tx, { action: 'enrollment.rejoined', ...event })
      } else {
        await tx.enrollment.create({ data: { id: newId('enr'), classId: cls.id, userId: me.id } })
        await this.audit.recordLifecycle(tx, { action: 'enrollment.joined', ...event })
      }
      return true
    })
    let joined: boolean
    try {
      joined = await attempt()
    } catch (err) {
      // The membership row can still be created at the same moment by an admin adding this person (not under the
      // learner lock). The losing transaction rolled back completely; deciding once more gives the settled answer.
      if (!isP2002(err)) throw err
      joined = await attempt()
    }
    return { class: summary, joined }
  }

  @Get(':classId')
  async get(@Me() me: CurrentUser, @Param('classId') classId: string) {
    const a = await this.access.viewClass(me, classId)
    return classView(a.cls, await this.teacherIds(classId), a.isTeacher || a.isOrgAdmin)
  }

  /**
   * Class settings. Name, grade, join code on/off and classroom sign-in: the class's teachers and organization admins.
   * Archive and restore (`archived`): organization admins only (D5.3-2, WP-3); teachers 403. An archived class takes
   * nothing but a restore (409 class_archived). `expectedRevision` (WP-2): a stale edit is refused with 409
   * stale_revision instead of silently overwriting someone else's change. A request that changes nothing (e.g. archiving
   * an archived class) changes nothing — no new archivedAt, no revision bump, no event.
   */
  @Patch(':classId')
  async update(@Me() me: CurrentUser, @Param('classId') classId: string, @Body() dto: ClassPatchDto) {
    if (dto.archived !== undefined) await this.access.adminClass(me, classId)
    else await this.access.teachClass(me, classId)
    const settings = dto.name !== undefined || dto.grade !== undefined || dto.joinCodeEnabled !== undefined || dto.classroomSignInEnabled !== undefined
    const cls = await this.prisma.$transaction(async (tx) => {
      // Locked FOR UPDATE: concurrent changes to one class run one after the other, so the revision check and each event
      // below see the state the change is really applied to (two simultaneous archives write one class.archived).
      const before = await lockClass(tx, classId, 'update')
      if (dto.expectedRevision !== undefined && dto.expectedRevision !== before.revision) throw staleRevision(before.revision)
      // An archived class takes only `archived` (a restore, or a harmless repeat of the archive); no setting changes.
      if (before.archivedAt && (settings || dto.archived === undefined)) throw classArchived()
      const events = classSettingEvents(before, dto)
      const archivedAt = events.includes('class.archived') ? new Date() : events.includes('class.restored') ? null : undefined
      if (!settings && archivedAt === undefined) return tx.classRoom.findUniqueOrThrow({ where: { id: classId } })
      const next = await tx.classRoom.update({
        where: { id: classId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.grade !== undefined ? { grade: dto.grade.trim() || null } : {}),
          ...(archivedAt !== undefined ? { archivedAt } : {}),
          ...(dto.joinCodeEnabled !== undefined ? { joinCodeEnabled: dto.joinCodeEnabled } : {}),
          ...(dto.classroomSignInEnabled !== undefined ? { classroomSignInEnabled: dto.classroomSignInEnabled } : {}),
          revision: { increment: 1 },
        },
      })
      for (const action of events) {
        await this.audit.recordLifecycle(tx, { action, actorId: me.id, entityId: classId, relatedEntityId: before.organizationId, organizationId: before.organizationId })
      }
      return next
    })
    return classView(cls, await this.teacherIds(classId), true)
  }

  @HttpCode(200)
  @Post(':classId/join-code')
  async rotate(@Me() me: CurrentUser, @Param('classId') classId: string) {
    const a = await this.access.manageClass(me, classId)
    const joinCode = await this.uniqueCode()
    // The code itself is never recorded (old or new): the event says only that it changed. A rotation is a change of the
    // class, so it raises the revision (WP-2): an edit prepared before it is stale.
    const cls = await this.prisma.$transaction(async (tx) => {
      const before = await lockClass(tx, classId, 'update')
      if (before.archivedAt) throw classArchived()
      const c = await tx.classRoom.update({ where: { id: classId }, data: { joinCode, revision: { increment: 1 } } })
      await this.audit.recordLifecycle(tx, { action: 'class.code_rotated', actorId: me.id, entityId: classId, relatedEntityId: a.cls.organizationId, organizationId: a.cls.organizationId })
      return c
    })
    return { joinCode: cls.joinCode, revision: cls.revision }
  }

  @HttpCode(204)
  @Post(':classId/teachers')
  async addTeacher(@Me() me: CurrentUser, @Param('classId') classId: string, @Body() dto: TeacherAddDto): Promise<void> {
    const a = await this.access.manageClass(me, classId)
    // Under the organization's staff lock (Phase 5.1): the role check and the insert cannot interleave with that person
    // being removed from the organization, which would leave a teacher of a class who is no longer a member.
    await this.prisma.$transaction(async (tx) => {
      await lockOrganizationStaff(tx, a.cls.organizationId)
      await lockActiveClass(tx, classId)
      const m = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: a.cls.organizationId, userId: dto.userId } } })
      if (m?.role !== 'teacher' && m?.role !== 'admin') throw unprocessable('not_a_teacher', 'Co-teachers must be teachers of the same organization.')
      await tx.classTeacher.upsert({ where: { classId_userId: { classId, userId: dto.userId } }, create: { classId, userId: dto.userId }, update: {} })
    })
    // Phase 5.5 WP-4 (P3): the co-teacher's user id as the related subject.
    await this.audit.record({ actorId: me.id, action: 'class.teacher_added', entity: 'class', entityId: classId, relatedEntityId: dto.userId, organizationId: a.cls.organizationId })
  }

  /**
   * Remove a co-teacher (Phase 3.5): a teacher of the class or an org admin; a teacher may also remove themselves. The last
   * teacher cannot be removed (the class would have nobody to manage it). Learners, work and hand-ins are untouched.
   */
  @HttpCode(204)
  @Delete(':classId/teachers/:userId')
  async removeTeacher(@Me() me: CurrentUser, @Param('classId') classId: string, @Param('userId') userId: string): Promise<void> {
    const a = await this.access.manageClass(me, classId)
    // Count and delete under the organization's staff lock (Phase 5.1): two teachers removing each other at once, or a
    // removal racing an organization member removal, cannot leave the class with no teacher.
    await this.prisma.$transaction(async (tx) => {
      await lockOrganizationStaff(tx, a.cls.organizationId)
      await lockActiveClass(tx, classId)
      const teachers = (await tx.classTeacher.findMany({ where: { classId }, select: { userId: true } })).map((t) => t.userId)
      if (!teachers.includes(userId)) throw notFound('That teacher')
      if (teachers.length === 1) throw conflict('last_teacher', 'A class needs at least one teacher. Add another teacher first.')
      await tx.classTeacher.delete({ where: { classId_userId: { classId, userId } } })
    })
    await this.audit.record({ actorId: me.id, action: 'class.teacher_removed', entity: 'class', entityId: classId, relatedEntityId: userId, organizationId: a.cls.organizationId })
  }

  @Get(':classId/students')
  async roster(@Me() me: CurrentUser, @Param('classId') classId: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const a = await this.access.staffViewClass(me, classId)
    const take = clampLimit(limit, 100, 500)
    const after = this.cursors.require(me.id, cursor)
    const rows = await this.prisma.enrollment.findMany({
      // Current learners only: a promoted staff member's kept enrollment is history, not a learner of this class.
      where: { classId, ...currentLearnerWhere(a.cls.organizationId), ...(after ? { id: { gt: after } } : {}) },
      include: { user: true }, orderBy: { id: 'asc' }, take: take + 1,
    })
    const page = rows.slice(0, take)
    return { items: page.map((e) => publicUser(e.user, false)), nextCursor: rows.length > take ? this.cursors.encode(me.id, page[page.length - 1].id) : null }
  }

  /**
   * Teacher-created learner accounts (ADR-018): no email needed; each learner gets a stable id, a unique username (never the
   * name alone) and a one-time PIN or password, returned only in this response. Names already in the class are reported
   * as possible duplicates and not created unless the teacher confirms.
   */
  @Post(':classId/students')
  async createStudents(@Me() me: CurrentUser, @Param('classId') classId: string, @Body() dto: StudentsCreateDto) {
    const a = await this.access.manageClass(me, classId)
    const kind = dto.credential ?? 'pin'
    // Possible duplicates are compared with the class's current learners (staff with a kept enrollment are not learners).
    const enrolled = await this.prisma.enrollment.findMany({ where: { classId, ...currentLearnerWhere(a.cls.organizationId) }, include: { user: true } })
    const possibleDuplicates: { displayName: string; existingUserId: string }[] = []
    // Every row is checked before anything is created (Phase 3.5): a username problem on a later row used to leave the
    // earlier learners created while the teacher never saw their one-time PINs.
    const plan: { displayName: string; username?: string }[] = []
    const requested = new Set<string>()
    for (const l of dto.learners) {
      const name = l.displayName.trim()
      const twin = enrolled.find((e) => e.user.displayName.toLowerCase() === name.toLowerCase())
      if (twin && !dto.confirmDuplicates) { possibleDuplicates.push({ displayName: name, existingUserId: twin.userId }); continue }
      const username = l.username?.toLowerCase()
      if (username) {
        if (requested.has(username) || (await this.prisma.user.findUnique({ where: { username } }))) throw conflict('already_exists', `The username “${username}” is already used. Nothing was created.`)
        requested.add(username)
      }
      plan.push({ displayName: name, ...(username ? { username } : {}) })
    }
    const created = await this.createLearnerAccounts(me, a.cls.organizationId, classId, kind, plan)
    return { created: created.map((c) => ({ user: c.user, oneTimeCredential: c.oneTimeCredential })), possibleDuplicates }
  }

  /** A username that is free now and not used by another learner of this batch. */
  private async freeUsername(name: string, taken: Set<string>): Promise<string> {
    for (;;) {
      const candidate = `${slug(name)}.${randomBytes(2).toString('hex')}`
      if (!taken.has(candidate) && !(await this.prisma.user.findUnique({ where: { username: candidate } }))) { taken.add(candidate); return candidate }
    }
  }

  /**
   * Create learner accounts all at once: user, organization membership, enrollment and credential for every learner in
   * ONE transaction, so either every account exists with its credential or none does. Secrets are hashed before the
   * transaction (Argon2 is slow) and returned only to the caller; they are never stored in clear or logged. `before` runs
   * first inside the same transaction (the import's idempotency record).
   */
  private async createLearnerAccounts(
    me: CurrentUser, organizationId: string, classId: string, kind: 'pin' | 'password',
    plan: readonly { displayName: string; username?: string }[],
    before?: (tx: Prisma.TransactionClient, accounts: readonly { id: string; displayName: string; username: string }[]) => Promise<void>,
  ): Promise<{ user: ReturnType<typeof publicUser>; oneTimeCredential: string }[]> {
    const taken = new Set(plan.map((p) => p.username).filter((u): u is string => !!u))
    const prepared: { id: string; displayName: string; username: string; secret: string; hash: string }[] = []
    for (const p of plan) {
      const username = p.username ?? (await this.freeUsername(p.displayName, taken))
      const secret = kind === 'pin' ? this.credentials.newPin() : randomBytes(9).toString('base64url')
      prepared.push({ id: newId('user'), displayName: p.displayName, username, secret, hash: await this.credentials.hash(secret) })
    }
    let users: User[]
    try {
      users = await this.prisma.$transaction(async (tx) => {
        // Re-checked under the class lock (WP-3): an archive committed meanwhile refuses the whole batch.
        await lockActiveClass(tx, classId)
        if (before) await before(tx, prepared.map((p) => ({ id: p.id, displayName: p.displayName, username: p.username })))
        const out: User[] = []
        for (const p of prepared) {
          const u = await tx.user.create({ data: { id: p.id, displayName: p.displayName, username: p.username, role: 'student', color: '#2563EB', managedByOrganizationId: organizationId } })
          await tx.membership.upsert({ where: { organizationId_userId: { organizationId, userId: u.id } }, create: { id: newId('mem'), organizationId, userId: u.id, role: 'student' }, update: {} })
          await tx.enrollment.create({ data: { id: newId('enr'), classId, userId: u.id } })
          await tx.credential.create({ data: { id: newId('cred'), userId: u.id, kind, hash: p.hash } })
          out.push(u)
        }
        return out
      }, { maxWait: 10_000, timeout: 120_000 })
    } catch (err) {
      if (isUniqueViolation(err, 'username')) throw conflict('already_exists', 'A username was taken by someone else just now. Nothing was created; check the learners again.')
      throw err
    }
    for (const u of users) await this.audit.record({ actorId: me.id, action: 'learner.created', entity: 'user', entityId: u.id, organizationId })
    return users.map((u, i) => ({ user: publicUser(u, false), oneTimeCredential: prepared[i].secret }))
  }

  private async importContext(classId: string) {
    // "Already in the class" = its current learners (the same rule as the roster and the duplicate check above).
    const { organizationId } = await this.prisma.classRoom.findUniqueOrThrow({ where: { id: classId }, select: { organizationId: true } })
    const enrolled = await this.prisma.enrollment.findMany({ where: { classId, ...currentLearnerWhere(organizationId) }, include: { user: { select: { displayName: true } } } })
    return {
      inClass: new Set(enrolled.map((e) => nameKey(e.user.displayName))),
      usernameTaken: async (u: string) => !!(await this.prisma.user.findUnique({ where: { username: u }, select: { id: true } })),
    }
  }

  private async validateImport(classId: string, csv: unknown): Promise<ImportPreview> {
    try {
      return await validateLearnerFile(csv, await this.importContext(classId))
    } catch (err) {
      if (err instanceof ImportFileError) throw unprocessable(err.code, err.message)
      throw err
    }
  }

  /**
   * Bulk import, step 1 (Phase 3.5): check a CSV of learners and say, row by row, what would happen. Nothing is created
   * or stored. Teachers of the class (and org admins) only.
   */
  @RateLimit(20, 60_000)
  @HttpCode(200)
  @Post(':classId/students/import/preview')
  async previewImport(@Me() me: CurrentUser, @Param('classId') classId: string, @Body() dto: ImportPreviewDto) {
    await this.access.manageClass(me, classId)
    return { ...(await this.validateImport(classId, dto.csv)), limits: IMPORT_LIMITS }
  }

  /**
   * Bulk import, step 2: the file is validated again (the preview is never trusted) and every "ready" row — plus rows
   * already in the class when `includeDuplicates` — is created in one transaction with a new one-time credential.
   * Invalid rows are reported as failed and never created. `importKey` makes retries safe: the same key returns the stored
   * summary (which never contains credentials) instead of creating the learners again; the same key with a different
   * file is refused. One-time credentials appear only in the first, successful answer.
   */
  @RateLimit(10, 60_000)
  @Post(':classId/students/import')
  async importStudents(@Me() me: CurrentUser, @Param('classId') classId: string, @Body() dto: ImportDto) {
    const a = await this.access.manageClass(me, classId)
    const path = `/classes/${classId}/students/import`
    const fileHash = createHash('sha256').update(dto.csv).digest('hex')
    const replay = async () => {
      const seen = await this.prisma.idempotencyKey.findUnique({ where: { userId_key: { userId: me.id, key: dto.importKey } } })
      if (!seen) return null
      const stored = seen.response as unknown as StoredImport
      if (seen.path !== path || stored.fileHash !== fileHash) throw conflict('idempotency_mismatch', 'This import key was already used for a different file or class. Start the import again.')
      return { ...stored.summary, alreadyProcessed: true as const, created: stored.summary.created.map((c) => ({ ...c, oneTimeCredential: null })) }
    }
    const earlier = await replay()
    if (earlier) return earlier

    const preview = await this.validateImport(classId, dto.csv)
    const take = preview.rows.filter((r) => r.status === 'ready' || (r.status === 'duplicate' && dto.includeDuplicates))
    const skipped = preview.rows.filter((r) => r.status === 'duplicate' && !dto.includeDuplicates).map((r) => ({ line: r.line, displayName: r.displayName, issues: r.issues }))
    const failed = preview.rows.filter((r) => r.status === 'invalid').map((r) => ({ line: r.line, displayName: r.displayName, issues: r.issues }))
    const counts = { total: preview.counts.total, created: take.length, skipped: skipped.length, failed: failed.length }
    let summary: StoredImport['summary'] | null = null
    let accounts: { user: ReturnType<typeof publicUser>; oneTimeCredential: string }[]
    try {
      accounts = await this.createLearnerAccounts(me, a.cls.organizationId, classId, 'pin', take.map((r) => ({ displayName: r.displayName, ...(r.username ? { username: r.username } : {}) })), async (tx, planned) => {
        // Written first, in the same transaction as the accounts: a concurrent retry with the same key fails here and
        // creates nothing, and the record always names exactly who was created (never a credential).
        summary = { counts, created: planned.map((p, i) => ({ line: take[i].line, userId: p.id, displayName: p.displayName, username: p.username })), skipped, failed }
        const record: StoredImport = { fileHash, summary }
        await tx.idempotencyKey.create({ data: { userId: me.id, key: dto.importKey, method: 'POST', path, status: 200, response: record as unknown as Prisma.InputJsonValue } })
      })
    } catch (err) {
      if (isUniqueViolation(err)) {
        const again = await replay()
        if (again) return again
      }
      throw err
    }
    const done = summary as StoredImport['summary'] | null
    if (!done) throw new Error('import summary missing')
    await this.audit.record({ actorId: me.id, action: 'learners.imported', entity: 'class', entityId: classId, organizationId: a.cls.organizationId })
    return { ...done, alreadyProcessed: false as const, created: done.created.map((c, i) => ({ ...c, oneTimeCredential: accounts[i].oneTimeCredential })) }
  }

  @HttpCode(204)
  @Delete(':classId/students/:userId')
  async removeStudent(@Me() me: CurrentUser, @Param('classId') classId: string, @Param('userId') userId: string): Promise<void> {
    const a = await this.access.manageClass(me, classId)
    await this.prisma.$transaction(async (tx) => {
      // The learner's lock (WP-2): a removal cannot interleave with a join, leave or transfer of the same learner.
      await lockLearner(tx, userId)
      await lockActiveClass(tx, classId)
      const r = await tx.enrollment.updateMany({ where: { classId, userId, leftAt: null }, data: { leftAt: new Date() } })
      if (!r.count) throw notFound('That student')
      await this.audit.recordLifecycle(tx, { action: 'enrollment.removed', actorId: me.id, entityId: userId, relatedEntityId: classId, organizationId: a.cls.organizationId })
    })
  }

  /** A teacher resets a learner's PIN/password: only for accounts their organization manages; all sessions end. */
  @HttpCode(200)
  @Post(':classId/students/:userId/credential')
  async resetCredential(@Me() me: CurrentUser, @Param('classId') classId: string, @Param('userId') userId: string) {
    const a = await this.access.manageClass(me, classId)
    // Current learners only (Phase 5.3 final remediation): a learner since made a teacher or admin keeps the enrollment as
    // history, but a class teacher must never reset — and so learn — a staff member's credential.
    const e = await this.prisma.enrollment.findFirst({ where: { classId, userId, ...currentLearnerWhere(a.cls.organizationId) }, include: { user: { include: { credentials: true } } } })
    if (!e || e.user.managedByOrganizationId !== a.cls.organizationId) throw notFound('That student')
    const kind = e.user.credentials.some((c) => c.kind === 'pin') ? 'pin' : 'password'
    const secret = kind === 'pin' ? this.credentials.newPin() : randomBytes(9).toString('base64url')
    await this.credentials.set(userId, kind, secret)
    await this.auth.revokeAll(userId)
    await this.audit.record({ actorId: me.id, action: 'credential.reset', entity: 'user', entityId: userId, organizationId: a.cls.organizationId })
    return { credential: secret }
  }

  /** Leave a class (self). The learner keeps everything they own. */
  @HttpCode(204)
  @Delete(':classId/enrollment')
  async leave(@Me() me: CurrentUser, @Param('classId') classId: string): Promise<void> {
    const left = await this.prisma.$transaction(async (tx) => {
      await lockLearner(tx, me.id)
      const active = await tx.enrollment.findFirst({ where: { classId, userId: me.id, leftAt: null } })
      if (!active) return false
      // An archived class is frozen (WP-3): its membership does not change until it is restored.
      const cls = await lockActiveClass(tx, classId)
      await tx.enrollment.update({ where: { id: active.id }, data: { leftAt: new Date() } })
      await this.audit.recordLifecycle(tx, { action: 'enrollment.left', actorId: me.id, entityId: me.id, relatedEntityId: classId, organizationId: cls.organizationId })
      return true
    })
    // Leaving again is harmless (no second event); never having been in the class is "not found".
    if (!left && !(await this.prisma.enrollment.findFirst({ where: { classId, userId: me.id } }))) throw notFound('That class')
  }

  /**
   * Move a learner to another class of the same organization (Phase 5.3 WP-5, decision D5.3-4). Allowed for an admin of
   * the organization, or a teacher of BOTH classes; learners 403; a class of another organization (or one the caller
   * cannot see) is "not found". One transaction under the learner's lock, the organization's staff lock (so it cannot
   * interleave with the learner being removed from the organization) and both classes locked FOR SHARE (so neither can
   * be archived meanwhile): the source enrollment ends (leftAt — the history stays), the destination enrollment is created
   * or re-activated, and two events with the same time record it (out of the source, into the destination). Nothing the
   * learner owns moves or changes: projects, hand-ins, reviews and progress stay exactly where they are.
   */
  @HttpCode(200)
  @Post(':classId/students/:userId/transfer')
  async transfer(@Me() me: CurrentUser, @Param('classId') classId: string, @Param('userId') userId: string, @Body() dto: TransferDto) {
    const from = await this.access.teachClass(me, classId)
    if (dto.toClassId === classId) throw unprocessable('same_class', 'Choose a different class to move the learner to.')
    const to = await this.access.classAccess(me, dto.toClassId)
    if (!to || to.cls.organizationId !== from.cls.organizationId) throw notFound('That class')
    if (!from.isOrgAdmin && !(from.isTeacher && to.isTeacher)) throw forbidden('Only an admin of this organization, or a teacher of both classes, can move a learner.')
    const organizationId = from.cls.organizationId
    const at = new Date()
    await this.prisma.$transaction(async (tx) => {
      await lockLearner(tx, userId)
      await lockOrganizationStaff(tx, organizationId)
      // Both classes in a fixed order, so two transfers in opposite directions cannot deadlock.
      const [a, b] = [classId, dto.toClassId].sort()
      const locked = new Map([[a, await lockClass(tx, a, 'share')], [b, await lockClass(tx, b, 'share')]])
      if (locked.get(classId)!.archivedAt || locked.get(dto.toClassId)!.archivedAt) throw classArchived()
      // Only a current learner is moved (a staff member's kept enrollment is history, not a learner to move).
      const source = await tx.enrollment.findFirst({ where: { classId, userId, ...currentLearnerWhere(organizationId) } })
      if (!source) throw notFound('That student')
      const member = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } })
      if (!member) throw notFound('That student')
      const dest = await tx.enrollment.findUnique({ where: { classId_userId: { classId: dto.toClassId, userId } } })
      if (dest && !dest.leftAt) throw conflict('already_enrolled', 'This learner is already in that class.')
      await tx.enrollment.update({ where: { id: source.id }, data: { leftAt: at } })
      if (dest) await tx.enrollment.update({ where: { id: dest.id }, data: { leftAt: null } })
      else await tx.enrollment.create({ data: { id: newId('enr'), classId: dto.toClassId, userId } })
      const event = { actorId: me.id, entityId: userId, organizationId, at }
      await this.audit.recordLifecycle(tx, { action: 'enrollment.transferred_out', relatedEntityId: classId, ...event })
      await this.audit.recordLifecycle(tx, { action: 'enrollment.transferred_in', relatedEntityId: dto.toClassId, ...event })
    })
    return { userId, fromClassId: classId, toClassId: dto.toClassId }
  }

  /**
   * Former learners of a class (Phase 5.3 WP-6, decision D5.3-3): everyone whose enrollment here has ended, newest first,
   * with how it ended when the lifecycle audit knows (removed, left, transferred — with the destination class — and
   * `ended` otherwise, e.g. removed from the organization or before these events existed). Staff of the class only:
   * teachers, organization admins, platform oversight. The current roster (GET …/students) never includes them.
   */
  @Get(':classId/students/former')
  async former(@Me() me: CurrentUser, @Param('classId') classId: string) {
    const a = await this.access.staffViewClass(me, classId)
    const rows = await this.prisma.enrollment.findMany({ where: { classId, leftAt: { not: null } }, include: { user: true }, orderBy: [{ leftAt: 'desc' }, { id: 'asc' }], take: 500 })
    const ids = rows.map((r) => r.userId)
    const events = ids.length
      ? await this.prisma.auditEvent.findMany({
        where: { relatedEntityId: classId, entity: 'user', entityId: { in: ids }, action: { in: ['enrollment.removed', 'enrollment.left', 'enrollment.transferred_out'] } },
        orderBy: { at: 'desc' },
      })
      : []
    const latest = new Map<string, (typeof events)[number]>()
    for (const e of events) if (e.entityId && !latest.has(e.entityId)) latest.set(e.entityId, e)
    const outs = [...latest.values()].filter((e) => e.action === 'enrollment.transferred_out')
    const ins = outs.length
      ? await this.prisma.auditEvent.findMany({ where: { action: 'enrollment.transferred_in', organizationId: a.cls.organizationId, OR: outs.map((o) => ({ entityId: o.entityId, at: o.at })) } })
      : []
    const destIds = [...new Set(ins.map((e) => e.relatedEntityId).filter((x): x is string => !!x))]
    const dests = new Map((destIds.length ? await this.prisma.classRoom.findMany({ where: { id: { in: destIds }, organizationId: a.cls.organizationId }, select: { id: true, name: true } }) : []).map((c) => [c.id, c]))
    const REASON = { 'enrollment.removed': 'removed', 'enrollment.left': 'left', 'enrollment.transferred_out': 'transferred' } as const
    return {
      items: rows.map((r) => {
        const e = latest.get(r.userId)
        const reason = e ? REASON[e.action as keyof typeof REASON] : 'ended'
        const inEvent = reason === 'transferred' ? ins.find((x) => x.entityId === r.userId && x.at.getTime() === e!.at.getTime()) : undefined
        const dest = inEvent?.relatedEntityId ? dests.get(inEvent.relatedEntityId) : undefined
        return { user: publicUser(r.user, false), leftAt: r.leftAt!.toISOString(), reason, transferredTo: dest ? { id: dest.id, name: dest.name } : null }
      }),
    }
  }
}

@Module({ imports: [AuthModule], controllers: [ClassesController] })
export class ClassesModule {}
