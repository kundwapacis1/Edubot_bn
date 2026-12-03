// Learner and class lifecycle integrity (Phase 5.3 WP-2/WP-3/WP-5). Two serialization points, both transaction-scoped
// (released at commit or rollback), the same mechanisms as the staff lock (common/staffLock.ts) and the sync feed:
//
//   • lockLearner: a per-learner advisory lock. Every enrollment change of one learner (join, re-join, leave, removal,
//     transfer) takes it first, so two of them can never interleave: simultaneous joins see each other's result, and a
//     transfer racing a removal cannot leave two active enrollments or none.
//   • lockClass: a row lock on the class. Archive and restore take it FOR UPDATE; a change inside a class takes it
//     FOR SHARE and re-checks archivedAt under it, so nothing can slip into a class that is being archived.
// No schema change.
import type { OrgRole, Prisma, UserRole } from '@prisma/client'
import { ApiError, conflict, notFound } from './errors'

/** Lock namespace for learner enrollment changes (the staff lock uses 7_316_002). */
const LEARNER_LOCK = 7_316_003

export async function lockLearner(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${LEARNER_LOCK}::int4, hashtext(${userId}::text))`
}

export interface LockedClass {
  id: string
  organizationId: string
  joinCode: string
  archivedAt: Date | null
  joinCodeEnabled: boolean
  classroomSignInEnabled: boolean
  revision: number
}

/** Lock the class row and return its current lifecycle state; 404 when it no longer exists. */
export async function lockClass(tx: Prisma.TransactionClient, classId: string, mode: 'update' | 'share'): Promise<LockedClass> {
  const rows = mode === 'update'
    ? await tx.$queryRaw<LockedClass[]>`SELECT "id", "organizationId", "joinCode", "archivedAt", "joinCodeEnabled", "classroomSignInEnabled", "revision" FROM "ClassRoom" WHERE "id" = ${classId} FOR UPDATE`
    : await tx.$queryRaw<LockedClass[]>`SELECT "id", "organizationId", "joinCode", "archivedAt", "joinCodeEnabled", "classroomSignInEnabled", "revision" FROM "ClassRoom" WHERE "id" = ${classId} FOR SHARE`
  if (!rows.length) throw notFound('That class')
  return rows[0]
}

/** Lock a class FOR SHARE and refuse when it is archived (re-checked under the lock: an archive may have just committed). */
export async function lockActiveClass(tx: Prisma.TransactionClient, classId: string): Promise<LockedClass> {
  const c = await lockClass(tx, classId, 'share')
  if (c.archivedAt) throw classArchived()
  return c
}

export const classArchived = () => conflict('class_archived', 'This class is archived, so nothing in it can change. An organization admin can restore it.')
export const staleRevision = (current: number) => conflict('stale_revision', 'This class was changed by someone else meanwhile. Reload it and try again.', { currentRevision: current })
export const staffCannotEnroll = () => new ApiError(409, 'staff_cannot_enroll', 'Teacher and admin accounts cannot join a class as a learner. Use a learner account to join.')

/** Staff accounts never enroll as learners (decision D5.3-10): staff by account role, or staff of the class's organization. */
export const STAFF_ACCOUNT_ROLES = new Set<UserRole>(['teacher', 'platform_admin', 'content_author'])

/**
 * The ONE definition of a current learner of a class (Phase 5.3 final remediation): an active enrollment, the
 * organization membership role `student`, and no staff account role. An enrollment that fails the last two conditions
 * (e.g. a learner later made a teacher or admin) stays in the database as history — it is neither a current learner nor
 * a former one. Derived from today's roles, so a demotion back to learner restores it without touching any data.
 */
export const qualifiesAsLearner = (orgRole: OrgRole | null | undefined, accountRole: UserRole): boolean => orgRole === 'student' && !STAFF_ACCOUNT_ROLES.has(accountRole)

/** `qualifiesAsLearner` as a Prisma filter on Enrollment, for the class's organization. */
export function currentLearnerWhere(organizationId: string): Prisma.EnrollmentWhereInput {
  return { leftAt: null, user: { role: { notIn: [...STAFF_ACCOUNT_ROLES] }, memberships: { some: { organizationId, role: 'student' } } } }
}

/** A Prisma unique-constraint violation (P2002), e.g. on Enrollment (classId, userId). */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002'
}
