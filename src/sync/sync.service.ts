// POST /sync/push and GET /sync/pull (docs/architecture/sync-contract.md, conflict-strategy.md).
//
// Push: each operation is handled on its own (one failure never rolls back the others), authorized exactly like the REST
// call it stands for, and recorded with its result under (user, opId) so a repeat returns the same answer ("duplicate")
// and changes nothing. Pull: a first sync reads a snapshot of everything the user can see; later syncs read the change
// feed after a cursor. Cursors are signed and bound to the user; one the server cannot honour answers 410.
import { Injectable } from '@nestjs/common'
import { Prisma, type Project, type ProjectVersion } from '@prisma/client'
import type { CurrentUser } from '../common/auth'
import { ApiError } from '../common/errors'
import { CLIENT_ID_PATTERN, Cursors, sameJson } from '../common/util'
import { checkContent, PROJECT_TYPES, type ProjectTypeName } from '../contracts/content'
import { loadConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { ProjectsService } from '../projects/projects.service'
import { EntitySyncRegistry } from './entity-sync'

export interface PushOperation {
  opId: string
  entity: string
  entityId: string
  action: 'create' | 'update' | 'delete'
  baseRevision?: number
  clientRevision: number
  clientAt?: string
  payload?: unknown
}

export type PushResult =
  | { opId: string; status: 'applied' | 'duplicate'; revision?: number }
  | { opId: string; status: 'conflict'; revision?: number; server?: unknown; conflictVersionId?: string }
  | { opId: string; status: 'rejected'; error: { code: string; message: string }; retryable?: boolean }

export interface PullChange { entity: string; entityId: string; action: 'upsert' | 'delete' | 'revoked'; revision?: number; data?: unknown }

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const json = (v: unknown) => v as Prisma.InputJsonValue
const reject = (opId: string, code: string, message: string, retryable = false): PushResult => ({ opId, status: 'rejected', error: { code, message }, retryable })

export function projectWire(p: Project, content: unknown) {
  return {
    id: p.id, ownerId: p.ownerId, name: p.name, type: p.type, visibility: p.visibility, everPreviewed: p.everPreviewed, isSample: p.isSample,
    createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(), currentVersion: p.currentVersion, revision: p.revision, content,
  }
}

export function versionWire(v: ProjectVersion) {
  return { id: v.id, projectId: v.projectId, number: v.number, kind: v.kind, label: v.label, createdAt: v.createdAt.toISOString(), createdBy: v.createdById, reconstructed: v.reconstructed, content: v.content }
}

@Injectable()
export class SyncService {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)

  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly entities: EntitySyncRegistry,
  ) {}

  // ── push ──────────────────────────────────────────────────────────────

  async push(me: CurrentUser, deviceId: string, operations: PushOperation[]): Promise<PushResult[]> {
    const out: PushResult[] = []
    const failed = new Set<string>()
    for (const op of operations) {
      const done = await this.prisma.syncOperation.findUnique({ where: { userId_opId: { userId: me.id, opId: op.opId } } })
      if (done) {
        const r = done.result as unknown as PushResult
        out.push(r.status === 'applied' ? { ...r, status: 'duplicate' } : r)
        continue
      }
      // A child whose parent was refused in the same batch cannot be applied either.
      const parent = op.entity === 'version' && isRec(op.payload) ? String(op.payload.projectId) : null
      let result: PushResult
      if (parent && failed.has(`project:${parent}`)) result = reject(op.opId, 'dependency_failed', 'The project this belongs to could not be saved.')
      else result = await this.applyOne(me, op)
      // Only a refused create leaves its children without a parent; a child of an existing project is authorized on its own
      // (so a foreign project answers not_found, exactly like one that does not exist).
      if (result.status === 'rejected' && op.action === 'create') failed.add(`${op.entity}:${op.entityId}`)
      // Retryable failures are not remembered, so the same opId can succeed later.
      if (!(result.status === 'rejected' && result.retryable)) {
        await this.prisma.syncOperation.create({ data: { userId: me.id, opId: op.opId, deviceId, entity: op.entity, entityId: op.entityId, action: op.action, result: json(result) } }).catch(() => undefined)
      }
      out.push(result)
    }
    return out
  }

  private async applyOne(me: CurrentUser, op: PushOperation): Promise<PushResult> {
    try {
      if (op.entity === 'project') return await this.applyProject(me, op)
      if (op.entity === 'version') return await this.applyVersion(me, op)
      const handler = this.entities.get(op.entity)
      if (handler) return await handler(me, op)
      return reject(op.opId, 'unsupported_entity', `“${op.entity}” is not synchronized.`)
    } catch (err) {
      if (err instanceof ApiError) {
        const code = err.code
        return reject(op.opId, code, err.message, err.getStatus() === 429 || err.getStatus() >= 500)
      }
      return reject(op.opId, 'internal', 'Something went wrong on our side.', true)
    }
  }

  private async applyProject(me: CurrentUser, op: PushOperation): Promise<PushResult> {
    const existing = await this.prisma.project.findUnique({ where: { id: op.entityId }, include: { members: true, content: true } })
    if (op.action === 'delete') {
      if (!existing) return { opId: op.opId, status: 'applied' } // never reached the server: nothing to delete
      if (existing.deletedAt) return existing.ownerId === me.id ? { opId: op.opId, status: 'applied', revision: existing.revision } : reject(op.opId, 'not_found', 'That project could not be found.')
      const revision = await this.projects.remove(me, op.entityId)
      return { opId: op.opId, status: 'applied', revision }
    }
    if (!isRec(op.payload)) return reject(op.opId, 'bad_request', 'The project data is missing.')
    const wire = op.payload
    const content = wire.content
    if (!existing) {
      if (!CLIENT_ID_PATTERN.test(op.entityId)) return reject(op.opId, 'invalid_id', 'That project id is not valid.')
      const type = String(wire.type) as ProjectTypeName
      if (!PROJECT_TYPES.includes(type)) return reject(op.opId, 'validation_failed', 'Unknown project type.')
      const p = await this.projects.create(me, { id: op.entityId, name: String(wire.name ?? 'Untitled project'), type, content, isSample: wire.isSample === true, everPreviewed: wire.everPreviewed === true })
      return { opId: op.opId, status: 'applied', revision: p.revision }
    }
    // Someone else's project, or one this user may not edit, looks like one that does not exist (load throws 404).
    const { permission, project } = await this.projects.load(me, op.entityId).catch(async (e) => {
      if (existing.deletedAt && existing.ownerId === me.id) return { permission: 'owner' as const, project: existing }
      throw e
    })
    if (permission !== 'owner' && permission !== 'editor') return reject(op.opId, 'not_found', 'That project could not be found.')
    const check = checkContent(project.type as ProjectTypeName, content)
    if (!check.ok) return reject(op.opId, check.code, check.message)
    const stale = op.baseRevision === undefined || op.baseRevision < existing.revision
    const differs = !sameJson(existing.content?.document, content)
    // The server copy stays current; the learner's work is kept as a conflict version (never silently lost).
    const keepAsConflict = async (): Promise<PushResult> => {
      const v = await this.prisma.$transaction((t) => this.projects.conflictVersion(me, op.entityId, content, op.baseRevision, t))
      const now = await this.prisma.project.findUnique({ where: { id: op.entityId }, include: { content: true } })
      const server = !now || now.deletedAt ? null : projectWire(now, now.content?.document ?? null)
      return { opId: op.opId, status: 'conflict', revision: now?.revision ?? existing.revision, server, conflictVersionId: v.id }
    }
    if (existing.deletedAt || (stale && differs)) return keepAsConflict()
    let revision = existing.revision
    if (differs) {
      // Saved only if nobody changed the project since it was read above (another device may be pushing right now).
      try {
        revision = await this.projects.saveContent(me, op.entityId, content, existing.revision)
      } catch (err) {
        if (err instanceof ApiError && err.code === 'stale_revision') return keepAsConflict()
        throw err
      }
    }
    const name = typeof wire.name === 'string' ? wire.name : undefined
    const everPreviewed = typeof wire.everPreviewed === 'boolean' ? wire.everPreviewed : undefined
    const nameChange = name !== undefined && name !== existing.name && permission === 'owner'
    if (nameChange || (everPreviewed !== undefined && everPreviewed !== existing.everPreviewed)) {
      const v = await this.projects.update(me, op.entityId, { ...(nameChange ? { name } : {}), ...(everPreviewed !== undefined ? { everPreviewed } : {}) })
      revision = v.revision
    }
    return { opId: op.opId, status: 'applied', revision }
  }

  private async applyVersion(me: CurrentUser, op: PushOperation): Promise<PushResult> {
    if (op.action !== 'create' || !isRec(op.payload)) return reject(op.opId, 'bad_request', 'Only new checkpoints can be sent.')
    const projectId = String(op.payload.projectId ?? '')
    if (op.payload.kind !== 'checkpoint') return reject(op.opId, 'validation_failed', 'Only checkpoints are created by devices; the server makes the other kinds.')
    const label = typeof op.payload.label === 'string' ? op.payload.label : undefined
    await this.projects.checkpoint(me, projectId, label, op.entityId)
    return { opId: op.opId, status: 'applied', revision: 1 }
  }

  // ── pull ──────────────────────────────────────────────────────────────

  /** Every feed row up to this seq was deleted by the retention job (retention/retention.service.ts); 0 = none. */
  private async prunedThrough(): Promise<bigint> {
    return (await this.prisma.syncFeedState.findUnique({ where: { id: 1 } }))?.prunedThroughSeq ?? 0n
  }

  async pull(me: CurrentUser, cursor: string | undefined, limit: number): Promise<{ changes: PullChange[]; cursor: string; hasMore: boolean }> {
    if (cursor) {
      const raw = this.cursors.decode(me.id, cursor)
      if (raw === null) throw new ApiError(410, 'cursor_expired', 'Please sync from the start again.')
      if (raw.startsWith('s:')) {
        const [, after, maxSeq] = raw.split(':')
        return this.snapshot(me, after || undefined, BigInt(maxSeq), limit)
      }
      return this.feed(me, BigInt(raw.slice(2)), limit)
    }
    // Read before the snapshot's data, so a change made meanwhile is delivered by the feed afterwards. Once every row has
    // been pruned there is no maximum left; the watermark is then the position (a cursor below it would answer 410).
    const max = (await this.prisma.syncChange.aggregate({ _max: { seq: true } }))._max.seq ?? 0n
    const pruned = await this.prunedThrough()
    return this.snapshot(me, undefined, max > pruned ? max : pruned, limit)
  }

  /** First sync: everything the user can see now, page by page; then continue from the feed position taken at the start. */
  private async snapshot(me: CurrentUser, afterId: string | undefined, maxSeq: bigint, limit: number) {
    const projects = await this.prisma.project.findMany({
      where: { deletedAt: null, OR: [{ ownerId: me.id }, { members: { some: { userId: me.id } } }], ...(afterId ? { id: { gt: afterId } } : {}) },
      include: { content: true, versions: { orderBy: { number: 'asc' } } }, orderBy: { id: 'asc' }, take: limit + 1,
    })
    const page = projects.slice(0, limit)
    const changes: PullChange[] = []
    for (const p of page) {
      changes.push({ entity: 'project', entityId: p.id, action: 'upsert', revision: p.revision, data: projectWire(p, p.content?.document ?? null) })
      for (const v of p.versions) changes.push({ entity: 'version', entityId: v.id, action: 'upsert', revision: 1, data: versionWire(v) })
    }
    for (const c of await this.entities.snapshot(me, afterId === undefined)) changes.push(c)
    const hasMore = projects.length > limit
    const cursor = hasMore ? this.cursors.encode(me.id, `s:${page[page.length - 1].id}:${maxSeq}`) : this.cursors.encode(me.id, `c:${maxSeq}`)
    return { changes, cursor, hasMore }
  }

  private async feed(me: CurrentUser, after: bigint, limit: number) {
    const rows = await this.prisma.syncChange.findMany({ where: { scopeUserId: me.id, seq: { gt: after } }, orderBy: { seq: 'asc' }, take: limit + 1 })
    // Feed rows are pruned after the retention period; a cursor before the pruned range may have missed changes, so it is
    // refused (sync-contract.md §5: never a partial guess). This holds even when no row is left at all. The watermark is
    // read AFTER the rows: a prune committing in between either left the rows read complete or is seen here.
    if (after < await this.prunedThrough()) throw new ApiError(410, 'cursor_expired', 'Please sync from the start again.')
    const page = rows.slice(0, limit)
    const changes: PullChange[] = []
    for (const r of page) {
      if (r.action === 'revoked') { changes.push({ entity: r.entity, entityId: r.entityId, action: 'revoked' }); continue }
      if (r.entity === 'project') {
        const p = await this.prisma.project.findUnique({ where: { id: r.entityId }, include: { content: true, members: true } })
        // Always the project as it is now (several rows for one project collapse to its current state on the device).
        const visible = p && !p.deletedAt && (p.ownerId === me.id || p.members.some((m) => m.userId === me.id))
        if (visible) changes.push({ entity: 'project', entityId: r.entityId, action: 'upsert', revision: p.revision, data: projectWire(p, p.content?.document ?? null) })
        else changes.push({ entity: 'project', entityId: r.entityId, action: !p || p.deletedAt ? 'delete' : 'revoked' })
      } else if (r.entity === 'version') {
        const v = await this.prisma.projectVersion.findUnique({ where: { id: r.entityId } })
        if (v) changes.push({ entity: 'version', entityId: v.id, action: 'upsert', revision: 1, data: versionWire(v) })
      } else {
        const c = await this.entities.load(me, r.entity, r.entityId, r.action)
        if (c) changes.push(c)
      }
    }
    const last = page.length ? page[page.length - 1].seq : after
    return { changes, cursor: this.cursors.encode(me.id, `c:${last}`), hasMore: rows.length > limit }
  }
}
