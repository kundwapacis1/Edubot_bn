// The one project model (ADR-011, project-contract.md, project-versioning.md). Rules ported from the client's
// lib/platform/services/projects.ts and authz.projectPermission, now enforced on the server.
import { Injectable } from '@nestjs/common'
import { Prisma, type Project, type ProjectContent, type ProjectMember, type ProjectVersion, type Visibility } from '@prisma/client'
import type { CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { ApiError, conflict, forbidden, notFound, unprocessable } from '../common/errors'
import { classArchived, currentLearnerWhere } from '../common/lifecycle'
import { CLIENT_ID_PATTERN, newId } from '../common/util'
import { checkContent, emptyContent, type ProjectTypeName } from '../contracts/content'
import { PrismaService } from '../prisma/prisma.service'
import { FeedService, type Tx } from '../sync/feed.service'
import { AuditService } from '../audit/audit.service'

export type Permission = 'owner' | 'editor' | 'teacher' | 'viewer'
const RANK: Record<Permission, number> = { viewer: 1, teacher: 2, editor: 3, owner: 4 }
/** Newest checkpoint/restore/conflict versions kept per project. Submission versions are never pruned. */
export const MAX_VERSIONS = 20

type FullProject = Project & { members: ProjectMember[] }

export function projectView(p: FullProject, permission: Permission) {
  return {
    id: p.id, ownerId: p.ownerId, name: p.name, type: p.type, visibility: p.visibility,
    organizationId: p.organizationId, classId: p.classId, assignmentId: p.assignmentId, scenario: p.scenario,
    members: p.members.map((m) => ({ userId: m.userId, permission: m.permission })),
    currentVersion: p.currentVersion, revision: p.revision, everPreviewed: p.everPreviewed, isSample: p.isSample, permission,
    createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(),
  }
}

export function versionView(v: ProjectVersion, withContent = false) {
  return {
    id: v.id, projectId: v.projectId, number: v.number, kind: v.kind, label: v.label, reconstructed: v.reconstructed,
    createdBy: v.createdById, createdAt: v.createdAt.toISOString(), ...(withContent ? { content: v.content } : {}),
  }
}

const scenarioOf = (content: unknown): string | null => {
  const d = (content as { definition?: { scenario?: unknown } })?.definition
  return typeof d?.scenario === 'string' ? d.scenario.slice(0, 60) : null
}

const json = (v: unknown) => v as Prisma.InputJsonValue

export function validContent(type: ProjectTypeName, content: unknown) {
  const c = checkContent(type, content)
  if (!c.ok) throw new ApiError(c.status, c.code, c.message)
  return c
}

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly feed: FeedService,
    private readonly audit: AuditService,
  ) {}

  /** The strongest permission the caller has, or null. Private means private. */
  async permission(me: CurrentUser, p: FullProject): Promise<Permission | null> {
    if (p.deletedAt) return null
    if (p.ownerId === me.id) return 'owner'
    const found: Permission[] = []
    const member = p.members.find((m) => m.userId === me.id)
    if (member) found.push(member.permission)
    // A teacher of any class the project was handed in to reads its submissions (and nothing else).
    if (await this.prisma.submission.count({ where: { projectId: p.id, classroom: { teachers: { some: { userId: me.id } } } } })) found.push('teacher')
    if (p.classId) {
      const teaches = await this.prisma.classTeacher.findUnique({ where: { classId_userId: { classId: p.classId, userId: me.id } } })
      if (p.visibility === 'class') {
        // Classmates see class-only projects only while the class is active (Phase 5.3 remediation, D5.3-1): an archived
        // class grants its learners nothing; its teachers keep their access to its history. And only CURRENT learners
        // count as classmates (the shared rule, common/lifecycle.ts): an enrollment kept as history after a promotion to
        // staff grants nothing; a demotion back to learner restores it.
        const inClass = teaches || (p.organizationId && (await this.prisma.enrollment.findFirst({ where: { classId: p.classId, userId: me.id, classroom: { archivedAt: null }, ...currentLearnerWhere(p.organizationId) } })))
        if (inClass) found.push('viewer')
      }
    }
    if (p.visibility === 'organization' && p.organizationId && (await this.access.orgRole(me.id, p.organizationId))) found.push('viewer')
    if (p.visibility === 'public') found.push('viewer')
    if (!found.length) return null
    return found.reduce((best, x) => (RANK[x] > RANK[best] ? x : best))
  }

  /** Load a project the caller may see; otherwise 404 — exactly like a project that does not exist. */
  async load(me: CurrentUser, id: string): Promise<{ project: FullProject; permission: Permission }> {
    const project = await this.prisma.project.findUnique({ where: { id }, include: { members: true } })
    const permission = project ? await this.permission(me, project) : null
    if (!project || !permission) throw notFound('That project')
    return { project, permission }
  }

  async editable(me: CurrentUser, id: string) {
    const r = await this.load(me, id)
    if (r.permission !== 'owner' && r.permission !== 'editor') throw forbidden('You can look at this project but not change it.')
    return r
  }

  async owned(me: CurrentUser, id: string) {
    const r = await this.load(me, id)
    if (r.permission !== 'owner') throw forbidden('Only the owner can do that.')
    return r
  }

  async listMine(me: CurrentUser, opts: { after?: { updatedAt: Date; id: string }; take: number; type?: ProjectTypeName; role?: 'owner' | 'member' }) {
    const scope: Prisma.ProjectWhereInput = opts.role === 'owner' ? { ownerId: me.id } : opts.role === 'member' ? { members: { some: { userId: me.id } } } : { OR: [{ ownerId: me.id }, { members: { some: { userId: me.id } } }] }
    const page: Prisma.ProjectWhereInput[] = opts.after ? [{ OR: [{ updatedAt: { lt: opts.after.updatedAt } }, { updatedAt: opts.after.updatedAt, id: { lt: opts.after.id } }] }] : []
    const where: Prisma.ProjectWhereInput = { deletedAt: null, ...(opts.type ? { type: opts.type } : {}), AND: [scope, ...page] }
    const rows = await this.prisma.project.findMany({ where, include: { members: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: opts.take + 1 })
    return rows
  }

  /** Create a project owned by the caller. A proposed id is used if well-formed and unused (offline creation). */
  async create(me: CurrentUser, input: { id?: string; name: string; type: ProjectTypeName; content?: unknown; isSample?: boolean; everPreviewed?: boolean; classId?: string; organizationId?: string; assignmentId?: string }, tx?: Tx) {
    const content = input.content ?? emptyContent(input.type)
    const check = validContent(input.type, content)
    const db = tx ?? this.prisma
    let id = newId('proj')
    if (input.id) {
      if (!CLIENT_ID_PATTERN.test(input.id)) throw unprocessable('invalid_id', 'That project id is not valid.')
      if (await db.project.findUnique({ where: { id: input.id } })) throw conflict('already_exists', 'That project id is already used.')
      id = input.id
    }
    const run = async (t: Tx) => {
      const project = await t.project.create({
        data: {
          id, ownerId: me.id, name: input.name.trim().slice(0, 100) || 'Untitled project', type: input.type, scenario: scenarioOf(content),
          isSample: !!input.isSample, everPreviewed: !!input.everPreviewed,
          ...(input.classId ? { classId: input.classId, organizationId: input.organizationId, assignmentId: input.assignmentId ?? null } : {}),
          content: { create: { kind: check.kind, schemaVersion: check.schemaVersion, document: json(content), sizeBytes: check.sizeBytes } },
        },
        include: { members: true },
      })
      await this.feed.record(t, { entity: 'project', entityId: id, action: 'upsert', revision: project.revision, userIds: [me.id] })
      return project
    }
    return tx ? run(tx) : this.prisma.$transaction(run)
  }

  async content(me: CurrentUser, id: string): Promise<ProjectContent & { revision: number }> {
    const { project, permission } = await this.load(me, id)
    // Teachers read the submitted version, not the learner's working copy.
    if (permission === 'teacher') throw notFound('That project')
    const c = await this.prisma.projectContent.findUnique({ where: { projectId: id } })
    if (!c) throw notFound('That project')
    return { ...c, revision: project.revision }
  }

  /**
   * Save content (autosave / manual save): no version is created. `ifMatch` = the revision the change is based on.
   * The revision check and the increment are one conditional UPDATE inside the transaction, so two saves based on the
   * same revision can never both succeed (the second sees the new revision and gets `stale_revision`).
   */
  async saveContent(me: CurrentUser, id: string, content: unknown, ifMatch?: number, tx?: Tx) {
    const { project } = await this.editable(me, id)
    const check = validContent(project.type as ProjectTypeName, content)
    const stale = async (db: Tx | PrismaService) => {
      const current = await db.project.findUnique({ where: { id }, include: { content: true } })
      return conflict('stale_revision', 'This project was changed somewhere else.', { revision: current?.revision ?? project.revision, content: current?.content?.document ?? null })
    }
    if (ifMatch !== undefined && ifMatch !== project.revision) throw await stale(this.prisma)
    const run = async (t: Tx) => {
      const claimed = await t.project.updateMany({
        where: { id, deletedAt: null, ...(ifMatch !== undefined ? { revision: ifMatch } : {}) },
        data: { revision: { increment: 1 }, scenario: scenarioOf(content) },
      })
      if (!claimed.count) throw await stale(t)
      const p = await t.project.findUniqueOrThrow({ where: { id } })
      await t.projectContent.update({ where: { projectId: id }, data: { kind: check.kind, schemaVersion: check.schemaVersion, document: json(content), sizeBytes: check.sizeBytes, revision: p.revision } })
      await this.feed.record(t, { entity: 'project', entityId: id, action: 'upsert', revision: p.revision, userIds: await this.feed.projectAudience(t, id) })
      return p.revision
    }
    return tx ? run(tx) : this.prisma.$transaction(run)
  }

  async update(me: CurrentUser, id: string, patch: { name?: string; visibility?: Visibility; everPreviewed?: boolean }, tx?: Tx) {
    const { project, permission } = await this.load(me, id)
    const ownerOnly = patch.name !== undefined || patch.visibility !== undefined
    if (ownerOnly && permission !== 'owner') throw forbidden('Only the owner can do that.')
    if (!ownerOnly && permission !== 'owner' && permission !== 'editor') throw forbidden('You can look at this project but not change it.')
    if (patch.visibility === 'class' && !project.classId) throw unprocessable('validation_failed', 'Only a project that belongs to a class can be shared with the class.')
    // No new sharing with an archived class (Phase 5.3 remediation); the owner can still edit and manage the project.
    if (patch.visibility === 'class' && project.classId && (await this.prisma.classRoom.findUnique({ where: { id: project.classId }, select: { archivedAt: true } }))?.archivedAt) throw classArchived()
    if (patch.visibility === 'organization' && !project.organizationId) throw unprocessable('validation_failed', 'Only a project that belongs to an organization can be shared with it.')
    // Publishing for minors is a pending product decision: learner accounts cannot make projects public yet.
    if (patch.visibility === 'public' && me.role === 'student') throw forbidden('Public sharing is not available for learner accounts yet.')
    const run = async (t: Tx) => {
      const p = await t.project.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 100) || project.name } : {}),
          ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
          ...(patch.everPreviewed !== undefined ? { everPreviewed: patch.everPreviewed } : {}),
          revision: { increment: 1 },
        },
        include: { members: true },
      })
      await this.feed.record(t, { entity: 'project', entityId: id, action: 'upsert', revision: p.revision, userIds: await this.feed.projectAudience(t, id) })
      return p
    }
    const p = tx ? await run(tx) : await this.prisma.$transaction(run)
    if (patch.visibility !== undefined) await this.audit.record({ actorId: me.id, action: 'project.visibility', entity: 'project', entityId: id, organizationId: project.organizationId })
    return projectView(p, permission)
  }

  async remove(me: CurrentUser, id: string, tx?: Tx): Promise<number> {
    const { project } = await this.owned(me, id)
    const run = async (t: Tx) => {
      const audience = await this.feed.projectAudience(t, id)
      const p = await t.project.update({ where: { id }, data: { deletedAt: new Date(), revision: { increment: 1 } } })
      await this.feed.record(t, { entity: 'project', entityId: id, action: 'delete', revision: p.revision, userIds: audience })
      return p.revision
    }
    const revision = tx ? await run(tx) : await this.prisma.$transaction(run)
    await this.audit.record({ actorId: me.id, action: 'project.deleted', entity: 'project', entityId: id, organizationId: project.organizationId })
    return revision
  }

  /** A private personal copy: never inherits a class, assignment, members or anyone's progress. */
  async duplicate(me: CurrentUser, id: string) {
    const { project, permission } = await this.load(me, id)
    if (permission === 'teacher') throw notFound('That project')
    const c = await this.prisma.projectContent.findUnique({ where: { projectId: id } })
    return this.create(me, { name: `${project.name} copy`, type: project.type as ProjectTypeName, content: c?.document })
  }

  /** Share with a user who belongs to one of the owner's organizations. */
  async share(me: CurrentUser, id: string, userId: string, permission: 'editor' | 'viewer') {
    await this.owned(me, id)
    if (userId === me.id) throw unprocessable('validation_failed', 'The owner already has full access.')
    const mine = await this.prisma.membership.findMany({ where: { userId: me.id }, select: { organizationId: true } })
    const shared = await this.prisma.membership.findFirst({ where: { userId, organizationId: { in: mine.map((m) => m.organizationId) } } })
    if (!shared) throw notFound('That person')
    await this.prisma.$transaction(async (t) => {
      await t.projectMember.upsert({ where: { projectId_userId: { projectId: id, userId } }, create: { projectId: id, userId, permission }, update: { permission } })
      const p = await t.project.update({ where: { id }, data: { revision: { increment: 1 } } })
      await this.feed.record(t, { entity: 'project', entityId: id, action: 'upsert', revision: p.revision, userIds: await this.feed.projectAudience(t, id) })
    })
  }

  async unshare(me: CurrentUser, id: string, userId: string) {
    const { project } = await this.load(me, id)
    if (project.ownerId !== me.id && userId !== me.id) throw forbidden('Only the owner can do that.')
    const removed = await this.prisma.projectMember.deleteMany({ where: { projectId: id, userId } })
    if (!removed.count) throw notFound('That member')
    await this.feed.record(this.prisma, { entity: 'project', entityId: id, action: 'revoked', userIds: [userId] })
  }

  // ── versions ─────────────────────────────────────────────────────────

  async listVersions(me: CurrentUser, id: string, opts: { beforeNumber?: number; take: number }) {
    const { permission } = await this.load(me, id)
    return this.prisma.projectVersion.findMany({
      where: { projectId: id, ...(permission === 'teacher' ? { kind: 'submission' } : {}), ...(opts.beforeNumber ? { number: { lt: opts.beforeNumber } } : {}) },
      orderBy: { number: 'desc' }, take: opts.take + 1,
    })
  }

  async getVersion(me: CurrentUser, id: string, versionId: string) {
    const { permission } = await this.load(me, id)
    const v = await this.prisma.projectVersion.findFirst({ where: { id: versionId, projectId: id, ...(permission === 'teacher' ? { kind: 'submission' } : {}) } })
    if (!v) throw notFound('That version')
    return v
  }

  /** Insert a version (server-assigned number), then prune old prunable versions. */
  async addVersion(t: Tx, input: { projectId: string; kind: ProjectVersion['kind']; label?: string | null; content: unknown; createdById: string; baseRevision?: number | null; id?: string; reconstructed?: boolean }) {
    const p = await t.project.update({ where: { id: input.projectId }, data: { currentVersion: { increment: 1 } } })
    const v = await t.projectVersion.create({
      data: {
        id: input.id && CLIENT_ID_PATTERN.test(input.id) && !(await t.projectVersion.findUnique({ where: { id: input.id } })) ? input.id : newId('ver'),
        projectId: input.projectId, number: p.currentVersion, kind: input.kind, label: input.label?.slice(0, 80) ?? null, content: json(input.content),
        createdById: input.createdById, baseRevision: input.baseRevision ?? null, reconstructed: !!input.reconstructed,
      },
    })
    const prunable = await t.projectVersion.findMany({ where: { projectId: input.projectId, kind: { in: ['checkpoint', 'restore', 'conflict'] }, submissions: { none: {} } }, orderBy: { number: 'desc' }, skip: MAX_VERSIONS, select: { id: true } })
    if (prunable.length) await t.projectVersion.deleteMany({ where: { id: { in: prunable.map((x) => x.id) } } })
    await this.feed.record(t, { entity: 'version', entityId: v.id, action: 'upsert', revision: 1, userIds: await this.feed.projectAudience(t, input.projectId) })
    return v
  }

  /** Checkpoint: the server snapshots its own current content. */
  async checkpoint(me: CurrentUser, id: string, label?: string, versionId?: string) {
    await this.editable(me, id)
    // A device that resends its checkpoint (the first answer was lost) names the same version id: it is already stored.
    if (versionId) {
      const same = await this.prisma.projectVersion.findFirst({ where: { id: versionId, projectId: id, kind: 'checkpoint' } })
      if (same) return same
    }
    return this.prisma.$transaction(async (t) => {
      const c = await t.projectContent.findUniqueOrThrow({ where: { projectId: id } })
      return this.addVersion(t, { projectId: id, kind: 'checkpoint', label: label?.trim() || null, content: c.document, createdById: me.id, id: versionId })
    })
  }

  /** Restore: the current content is first kept as a `restore` version, so nothing is lost. */
  async restore(me: CurrentUser, id: string, versionId: string, ifMatch?: number) {
    const { project } = await this.editable(me, id)
    if (ifMatch !== undefined && ifMatch !== project.revision) throw conflict('stale_revision', 'This project was changed somewhere else.', { revision: project.revision })
    const target = await this.prisma.projectVersion.findFirst({ where: { id: versionId, projectId: id } })
    if (!target) throw notFound('That version')
    return this.prisma.$transaction(async (t) => {
      const current = await t.projectContent.findUniqueOrThrow({ where: { projectId: id } })
      await this.addVersion(t, { projectId: id, kind: 'restore', label: `Before restoring version ${target.number}`, content: current.document, createdById: me.id })
      const check = validContent(project.type as ProjectTypeName, target.content)
      const p = await t.project.update({ where: { id }, data: { revision: { increment: 1 } } })
      await t.projectContent.update({ where: { projectId: id }, data: { document: json(target.content), kind: check.kind, schemaVersion: check.schemaVersion, sizeBytes: check.sizeBytes, revision: p.revision } })
      await this.feed.record(t, { entity: 'project', entityId: id, action: 'upsert', revision: p.revision, userIds: await this.feed.projectAudience(t, id) })
      return { revision: p.revision, updatedAt: p.updatedAt.toISOString() }
    })
  }

  /** A stale offline edit: keep the server copy current, keep the client's work as a `conflict` version (conflict-strategy.md). */
  async conflictVersion(me: CurrentUser, id: string, content: unknown, baseRevision: number | undefined, tx: Tx) {
    return this.addVersion(tx, { projectId: id, kind: 'conflict', label: 'Changes from another device', content, createdById: me.id, baseRevision: baseRevision ?? null })
  }
}
