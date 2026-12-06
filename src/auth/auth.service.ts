// Sessions: a short-lived access token (JWT: sub + sid only) and a rotating refresh token (random, stored as a hash).
// Rotation replaces the session row; presenting an already-rotated refresh token is treated as theft and revokes the
// whole family (every session descended from the same sign-in).
import { Inject, Injectable, Logger } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import type { User } from '@prisma/client'
import { Prisma } from '@prisma/client'
import { createHash, randomBytes } from 'node:crypto'
import { CONFIG, type AppConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { AuditService } from '../audit/audit.service'
import { ApiError, conflict, notFound, unauthenticated } from '../common/errors'
import { currentLearnerWhere } from '../common/lifecycle'
import { AttemptLimiter } from '../common/rateLimit'
import { newId } from '../common/util'
import { safeErrorInfo } from '../common/safe-error'
import { CredentialsService } from './credentials.service'
import type { ClassLoginDto, LoginDto, RegisterDto } from './auth.dto'

export interface IssuedSession {
  user: PublicUser
  accessToken: string
  expiresAt: string
  refreshToken: string
  refreshExpiresAt: Date
}

export interface PublicUser {
  id: string
  displayName: string
  username: string | null
  email?: string | null
  color: string
  role: User['role']
  band: string | null
  locale: string | null
  timeZone: string | null
  revision: number
  createdAt: string
  updatedAt: string
}

/** The account as its owner sees it (email only to the owner). */
export function publicUser(u: User, self = true): PublicUser {
  return {
    id: u.id, displayName: u.displayName, username: u.username, ...(self ? { email: u.email } : {}), color: u.color, role: u.role,
    band: u.band, locale: u.locale, timeZone: u.timeZone, revision: u.revision, createdAt: u.createdAt.toISOString(), updatedAt: u.updatedAt.toISOString(),
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const COLORS = ['#2563EB', '#14B8A6', '#F59E0B', '#8B5CF6', '#EF4444', '#10B981']
const WRONG = 'The name or password was not right.'
/** Classroom sign-in attempts (api-security.md §6). Wrong PINs also lock the learner (CredentialsService). */
export const LEARNER_ATTEMPTS_PER_MINUTE = 5
export const CLASS_ATTEMPTS_PER_MINUTE = 30

@Injectable()
export class AuthService {
  private readonly attempts = new AttemptLimiter()
  private readonly log = new Logger('Auth')

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly credentials: CredentialsService,
    private readonly audit: AuditService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async register(dto: RegisterDto, ip?: string, requestId?: string): Promise<IssuedSession> {
    const email = dto.email?.trim().toLowerCase() || null
    const username = dto.username?.trim().toLowerCase() || null
    if (!email && !username) throw conflict('login_required', 'Choose an email address or a username to sign in with.')
    let stage = 'duplicate_lookup'
    try {
      const taken = await this.prisma.user.findFirst({ where: { OR: [...(email ? [{ email }] : []), ...(username ? [{ username }] : [])] } })
      // One message for either clash, so the endpoint does not reveal which accounts exist.
      if (taken) throw conflict('already_exists', 'That email or username is already used.')
      const userId = newId('user')
      const sessionId = newId('ses')
      const familyId = newId('fam')
      const refreshToken = randomBytes(48).toString('base64url')
      const refreshExpiresAt = new Date(Date.now() + this.config.refreshTokenTtlDays * 86_400_000)
      stage = 'password_hash'
      const passwordHash = await this.credentials.hash(dto.password)
      // Sign before opening the transaction: if token creation fails, no account rows are committed.
      stage = 'access_token_sign'
      const accessToken = await this.jwt.signAsync({ sub: userId, sid: sessionId }, { expiresIn: this.config.accessTokenTtlSeconds })
      const expiresAt = new Date(Date.now() + this.config.accessTokenTtlSeconds * 1000).toISOString()
      const user = await this.prisma.$transaction(async (tx) => {
        let created: User
        stage = 'user_insert'
        try {
          created = await tx.user.create({
            data: {
              id: userId, displayName: dto.displayName.trim(), email, username, role: dto.role, locale: dto.locale ?? null,
              color: COLORS[Math.floor(Math.random() * COLORS.length)],
            },
          })
        } catch (err) {
          // The preflight lookup cannot prevent concurrent duplicates; preserve the unique constraint as authority.
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          this.log.warn(JSON.stringify({ event: 'auth.register.duplicate_race', requestId: requestId ?? null, error: safeErrorInfo(err) }))
            throw conflict('already_exists', 'That email or username is already used.')
          }
          throw err
        }
        stage = 'credential_insert'
        await tx.credential.create({ data: { id: newId('cred'), userId, kind: 'password', hash: passwordHash } })
        stage = 'session_insert'
        await tx.session.create({
          data: { id: sessionId, userId, familyId, refreshTokenHash: sha256(refreshToken), expiresAt: refreshExpiresAt },
        })
        return created
      })
      stage = 'audit_record'
      await this.audit.record({ actorId: user.id, action: 'user.registered', entity: 'user', entityId: user.id, ip })
      return { user: publicUser(user), accessToken, expiresAt, refreshToken, refreshExpiresAt }
    } catch (err) {
      if (!(err instanceof ApiError)) {
        this.log.error(JSON.stringify({ event: 'auth.register.failed', requestId: requestId ?? null, stage, error: safeErrorInfo(err, { stack: true }) }))
      }
      throw err
    }
  }

  async login(dto: LoginDto, ip?: string): Promise<IssuedSession> {
    const login = dto.login.trim().toLowerCase()
    const user = await this.prisma.user.findFirst({ where: { deletedAt: null, OR: [{ email: login }, { username: login }] } })
    const ok = user ? await this.credentials.check(user.id, 'password', dto.password) : (await this.credentials.hash(dto.password), false)
    if (!user || !ok) {
      await this.audit.record({ actorId: user?.id ?? null, action: 'auth.login_failed', entity: 'user', entityId: user?.id ?? null, ip })
      throw unauthenticated(WRONG, 'invalid_credentials')
    }
    await this.audit.record({ actorId: user.id, action: 'auth.login', entity: 'user', entityId: user.id, ip })
    return this.issue(user)
  }

  /** Young learners: class code + pick your name + PIN. The class must allow classroom sign-in. */
  async loginWithClass(dto: ClassLoginDto, ip?: string): Promise<IssuedSession> {
    const code = dto.code.trim().toUpperCase()
    // Limited per class and per learner, not per address (a classroom shares one). Refused before any PIN is checked.
    if (!this.attempts.take(`class:${code}`, CLASS_ATTEMPTS_PER_MINUTE, 60_000) || !this.attempts.take(`learner:${dto.userId}`, LEARNER_ATTEMPTS_PER_MINUTE, 60_000)) {
      await this.audit.record({ actorId: null, action: 'auth.class_login_throttled', entity: 'user', entityId: dto.userId, ip })
      throw new ApiError(429, 'rate_limited', 'Too many tries. Please wait a minute and try again.')
    }
    const cls = await this.prisma.classRoom.findFirst({ where: { joinCode: code, classroomSignInEnabled: true, archivedAt: null } })
    // Only a current learner signs in with a class code and PIN (Phase 5.3 final remediation): a learner since made a
    // teacher or admin keeps their enrollment as history, but a learner PIN must never open a staff session. Refused
    // exactly like a wrong PIN (same answer, same hashing time), so nothing is revealed about the account.
    const enrolled = cls ? await this.prisma.enrollment.findFirst({ where: { classId: cls.id, userId: dto.userId, ...currentLearnerWhere(cls.organizationId) }, include: { user: true } }) : null
    const ok = enrolled && !enrolled.user.deletedAt ? await this.credentials.check(enrolled.userId, 'pin', dto.pin) : (await this.credentials.hash(dto.pin), false)
    if (!enrolled || !ok) {
      await this.audit.record({ actorId: enrolled?.userId ?? null, action: 'auth.class_login_failed', entity: 'class', entityId: cls?.id ?? null, organizationId: cls?.organizationId, ip })
      throw unauthenticated('That PIN was not right. Ask your teacher if you forgot it.', 'invalid_credentials')
    }
    await this.audit.record({ actorId: enrolled.userId, action: 'auth.class_login', entity: 'class', entityId: cls!.id, organizationId: cls!.organizationId, ip })
    return this.issue(enrolled.user)
  }

  /** The learner picker for classroom sign-in: display names only, and only when the class allows it. */
  async classLookup(code: string): Promise<{ className: string; learners: { userId: string; displayName: string }[] }> {
    const cls = await this.prisma.classRoom.findFirst({ where: { joinCode: code.trim().toUpperCase(), classroomSignInEnabled: true, archivedAt: null } })
    // Unknown and disabled codes look the same.
    if (!cls) throw notFound('A class with that code')
    // The picker lists the class's current learners only (shared rule): staff names are never offered for PIN sign-in.
    const enrollments = await this.prisma.enrollment.findMany({ where: { classId: cls.id, AND: [currentLearnerWhere(cls.organizationId), { user: { deletedAt: null } }] }, include: { user: true }, orderBy: { user: { displayName: 'asc' } } })
    return { className: cls.name, learners: enrollments.map((e) => ({ userId: e.userId, displayName: e.user.displayName })) }
  }

  async refresh(refreshToken: string | undefined): Promise<IssuedSession> {
    if (!refreshToken) throw unauthenticated()
    const session = await this.prisma.session.findUnique({ where: { refreshTokenHash: sha256(refreshToken) }, include: { user: true } })
    if (!session) throw unauthenticated()
    if (session.revokedAt) {
      // A rotated token came back: someone else may hold it. End every session of this sign-in.
      await this.prisma.session.updateMany({ where: { familyId: session.familyId, revokedAt: null }, data: { revokedAt: new Date() } })
      await this.audit.record({ actorId: session.userId, action: 'auth.refresh_reuse', entity: 'session', entityId: session.familyId })
      throw unauthenticated()
    }
    if (session.expiresAt < new Date() || session.user.deletedAt) throw unauthenticated()
    await this.prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } })
    return this.issue(session.user, session.familyId)
  }

  async logout(sessionId: string): Promise<void> {
    const s = await this.prisma.session.findUnique({ where: { id: sessionId } })
    if (!s) return
    await this.prisma.session.updateMany({ where: { familyId: s.familyId, revokedAt: null }, data: { revokedAt: new Date() } })
    await this.audit.record({ actorId: s.userId, action: 'auth.logout', entity: 'session', entityId: s.familyId })
  }

  /** End every session of a user (after a credential reset). */
  async revokeAll(userId: string): Promise<void> {
    await this.prisma.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } })
  }

  private async issue(user: User, familyId = newId('fam')): Promise<IssuedSession> {
    const refreshToken = randomBytes(48).toString('base64url')
    const refreshExpiresAt = new Date(Date.now() + this.config.refreshTokenTtlDays * 86_400_000)
    const session = await this.prisma.session.create({
      data: { id: newId('ses'), userId: user.id, familyId, refreshTokenHash: sha256(refreshToken), expiresAt: refreshExpiresAt },
    })
    const accessToken = await this.jwt.signAsync({ sub: user.id, sid: session.id }, { expiresIn: this.config.accessTokenTtlSeconds })
    return { user: publicUser(user), accessToken, expiresAt: new Date(Date.now() + this.config.accessTokenTtlSeconds * 1000).toISOString(), refreshToken, refreshExpiresAt }
  }
}
