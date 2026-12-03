// Relationship checks shared by every module (api-security.md §2–4). Permissions come from relationships — organization
// membership role, class teacher, enrollment, project ownership/membership — loaded in the same request, never from the
// token or the body. Outsiders get 404 (they cannot tell the resource exists); only someone who may SEE a resource but
// not do an action gets 403.
//
// Platform administrators (Phase 5.3, decision D5.3-11): platform-level oversight is READ-ONLY. A platform admin who is
// not a member sees organizations and classes as an admin would (never join codes), but every change requires a real
// organization role — platform authority never silently stands in for it. Curriculum authority is separate and explicit
// (PlatformManagerAssignment, resources module).
//
// Archived classes (Phase 5.3 WP-3, decisions D5.3-1/2): teachers, organization admins and platform oversight may still
// read them; learners may not use them (their own work stays theirs, outside the class); nothing in them may change
// except a restore by an organization admin.
import { Global, Injectable, Module } from '@nestjs/common'
import type { ClassRoom, OrgRole } from '@prisma/client'
import { PrismaService } from '../prisma/prisma.service'
import type { CurrentUser } from './auth'
import { ApiError, forbidden, notFound } from './errors'
import { STAFF_ACCOUNT_ROLES, classArchived, qualifiesAsLearner } from './lifecycle'

export interface ClassAccess {
  cls: ClassRoom
  isTeacher: boolean
  isStudent: boolean
  /** An admin of the class's organization (by membership only). */
  isOrgAdmin: boolean
  /** A platform admin with no relationship to the class: read-only oversight. */
  isOversight: boolean
}

/** What a caller is to an organization: a member role, or 'platform' (read-only oversight of a platform admin). */
export type OrgStanding = OrgRole | 'platform'

@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  async orgRole(userId: string, organizationId: string): Promise<OrgRole | null> {
    const m = await this.prisma.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } })
    return m?.role ?? null
  }

  /** The caller's relationship to a class, or null when they have none (or it does not exist). */
  async classAccess(me: CurrentUser, classId: string): Promise<ClassAccess | null> {
    const cls = await this.prisma.classRoom.findUnique({ where: { id: classId } })
    if (!cls) return null
    const [teacher, enrolled, role] = await Promise.all([
      this.prisma.classTeacher.findUnique({ where: { classId_userId: { classId, userId: me.id } } }),
      this.prisma.enrollment.findFirst({ where: { classId, userId: me.id, leftAt: null } }),
      this.orgRole(me.id, cls.organizationId),
    ])
    const isOrgAdmin = role === 'admin'
    // Learner access needs more than an enrollment row (Phase 5.3 remediation, D5.3-10): the person must still be a
    // learner of the organization and must not hold a staff account role. A learner later made a teacher or admin keeps
    // their enrollment as history, but no longer acts as a learner (no starting assignments, no hand-ins).
    const isStudent = !!enrolled && qualifiesAsLearner(role, me.role)
    const isOversight = me.role === 'platform_admin' && !teacher && !isStudent && !isOrgAdmin
    if (!teacher && !isStudent && !isOrgAdmin && !isOversight) return null
    return { cls, isTeacher: !!teacher, isStudent, isOrgAdmin, isOversight }
  }

  /**
   * Teachers, enrolled students, organization admins and platform oversight may see a class. Everyone else: 404.
   * A learner (only) of an archived class is refused: 403 class_archived (they were in it, so its existence is no secret).
   */
  async viewClass(me: CurrentUser, classId: string): Promise<ClassAccess> {
    const a = await this.classAccess(me, classId)
    if (!a) throw notFound('That class')
    if (a.cls.archivedAt && !a.isTeacher && !a.isOrgAdmin && !a.isOversight) {
      throw new ApiError(403, 'class_archived', 'This class has been archived. Your own projects and hand-ins are still yours.')
    }
    return a
  }

  /** Read a class as staff: its teachers, organization admins, platform oversight. A learner gets 403; outsiders 404. */
  async staffViewClass(me: CurrentUser, classId: string): Promise<ClassAccess> {
    const a = await this.viewClass(me, classId)
    if (!a.isTeacher && !a.isOrgAdmin && !a.isOversight) throw forbidden('Only the class teacher can do that.')
    return a
  }

  /**
   * Teachers of the class and organization admins may manage it; a student in it gets 403; outsiders 404. Platform
   * oversight is read-only: 403. Reads go through staffViewClass; changes through manageClass (which also refuses an
   * archived class).
   */
  async teachClass(me: CurrentUser, classId: string): Promise<ClassAccess> {
    const a = await this.viewClass(me, classId)
    if (!a.isTeacher && !a.isOrgAdmin) throw forbidden(a.isOversight ? 'Platform oversight is read-only. Only members of this organization can change it.' : 'Only the class teacher can do that.')
    return a
  }

  /** Change something in a class: teachClass, and the class must not be archived (409 class_archived). */
  async manageClass(me: CurrentUser, classId: string): Promise<ClassAccess> {
    const a = await this.teachClass(me, classId)
    if (a.cls.archivedAt) throw classArchived()
    return a
  }

  /** Organization-level class decisions (archive, restore): an admin of the class's organization. Teachers 403. */
  async adminClass(me: CurrentUser, classId: string): Promise<ClassAccess> {
    const a = await this.viewClass(me, classId)
    if (!a.isOrgAdmin) throw forbidden('Only an admin of this organization can archive or restore a class.')
    return a
  }

  /** Members may see an organization; a platform admin has read-only oversight ('platform'); others get 404. */
  async viewOrg(me: CurrentUser, organizationId: string): Promise<OrgStanding> {
    const role = await this.orgRole(me.id, organizationId)
    if (role) return role
    if (me.role === 'platform_admin' && (await this.prisma.organization.findUnique({ where: { id: organizationId } }))) return 'platform'
    throw notFound('That organization')
  }

  /** Admins of the organization (by membership). Members and platform oversight: 403. */
  async adminOrg(me: CurrentUser, organizationId: string): Promise<void> {
    const role = await this.viewOrg(me, organizationId)
    if (role !== 'admin') throw forbidden(role === 'platform' ? 'Platform oversight is read-only. Only an admin of this organization can do that.' : 'Only an admin of this organization can do that.')
  }

  /** Read an organization as its admin would: admins and platform oversight. Teachers and learners 403. */
  async adminViewOrg(me: CurrentUser, organizationId: string): Promise<OrgStanding> {
    const role = await this.viewOrg(me, organizationId)
    if (role !== 'admin' && role !== 'platform') throw forbidden('Only an admin of this organization can see all its classes.')
    return role
  }

  /** Class ids the user teaches or attends (for scoping lists and the sync feed). */
  async classIdsOf(userId: string): Promise<string[]> {
    const [t, e] = await Promise.all([
      this.prisma.classTeacher.findMany({ where: { userId }, select: { classId: true } }),
      this.prisma.enrollment.findMany({ where: { userId, leftAt: null }, select: { classId: true } }),
    ])
    return [...new Set([...t.map((x) => x.classId), ...e.map((x) => x.classId)])]
  }

  /**
   * Active (not archived) classes the caller attends as a learner — what a learner's class-scoped lists show. Only where
   * they are still a learner of the class's organization, and never for staff accounts (same rule as classAccess).
   */
  async activeEnrolledClassIds(me: CurrentUser): Promise<string[]> {
    if (STAFF_ACCOUNT_ROLES.has(me.role)) return []
    const e = await this.prisma.enrollment.findMany({
      where: { userId: me.id, leftAt: null, classroom: { archivedAt: null, organization: { memberships: { some: { userId: me.id, role: 'student' } } } } },
      select: { classId: true },
    })
    return e.map((x) => x.classId)
  }
}

@Global()
@Module({ providers: [AccessService], exports: [AccessService] })
export class AccessModule {}
