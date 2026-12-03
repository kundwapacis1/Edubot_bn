// Phase 5.5 — the organization audit viewer (plan revision 4): list (WP-1), detail (WP-2) and CSV export with its
// `audit.exported` event (WP-8). Organization admins only (`adminOrg`, D5.5-1, D5.5-4): platform oversight, teachers and
// learners 403; non-members and other organizations 404. Authorization runs BEFORE any filter, cursor or data is read.
//
//   • Isolation: every query is restricted to the route's organization; class, membership and resource names are
//     resolved only for that organization's records, and every user id comes from that organization's own events.
//   • Allow-list: only ACTION_CATEGORY actions are ever read (§5.1).
//   • Platform staff (D5.5-8): `platform_admin` accounts, and non-member `content_author` accounts or (current or former)
//     Platform Managers, are shown only as "Platform administrator" — no id, name or username — and cannot be singled out
//     with the actor filter.
//   • Never selected: `ipHash`. Never exposed: secrets, codes, setting values.
//   • A fixed number of statements per page (events, users, memberships, classes, resources, organization).
import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import type { CurrentUser } from '../common/auth'
import { AccessService } from '../common/access'
import { ApiError, badRequest, conflict, notFound, unprocessable } from '../common/errors'
import { clampLimit, Cursors } from '../common/util'
import { loadConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { addDays, localDateOf, parsePeriod, type ReportPeriod } from '../reports/reports.timezone'
import { csvLine, type Cell } from '../reports/reports.csv'
import { AuditService, type ExportDetails } from './audit.service'
import { ACTION_CATEGORY, ALLOWED_ACTIONS, CATEGORY_LABEL, LIMITATIONS, actionsOf, describe, isAllowedAction, notRecorded, relatedTypeOf, subjectTypeOf, writeModeOf, type AllowedAction, type Category } from './audit-viewer.catalogue'

export const PLATFORM_ADMINISTRATOR = 'Platform administrator'
const NOT_RECORDED = 'Not recorded'
const UNAVAILABLE = 'no longer available'
/** D5.5-15 / §5.8: the export holds at most this many events (422 above it, before any byte is sent). */
export const EXPORT_CAP = 50_000
const EXPORT_PAGE = 1_000
const KEY = /^[A-Za-z0-9._:-]{1,64}$/

export interface AuditFilters { from?: string; to?: string; category?: Category; action?: AllowedAction; actorId?: string; subjectId?: string }

export interface ActorView { kind: 'user' | 'platform_administrator' | 'not_recorded'; userId: string | null; displayName: string | null; username: string | null }
export interface SubjectView { type: string; id: string | null; label: string | null; available: boolean }
export interface AuditItem {
  id: string
  at: string
  action: AllowedAction
  category: Category
  writeMode: 'transactional' | 'best_effort'
  description: string
  actor: ActorView
  subject: SubjectView
  related: SubjectView | null
}
export interface AuditDetail extends AuditItem {
  notRecorded: string[]
  /** The other half of a transfer (same learner, same instant), when it exists. */
  pair: AuditItem | null
  /** audit.exported only: the recorded period and filter categories (ids are never recorded). */
  export: { from: string; to: string; timeZone: string; filters: ExportDetails['filters'] } | null
}
export interface AuditList {
  period: { from: string; to: string; timeZone: string }
  filters: { category: Category | null; action: AllowedAction | null; actorId: string | null; subjectId: string | null }
  generatedAt: string
  items: AuditItem[]
  nextCursor: string | null
  limitations: string[]
}

type Row = { id: string; actorId: string | null; action: string; entity: string; entityId: string | null; relatedEntityId: string | null; organizationId: string | null; at: Date; details: Prisma.JsonValue | null }
const SELECT = { id: true, actorId: true, action: true, entity: true, entityId: true, relatedEntityId: true, organizationId: true, at: true, details: true } as const

interface Scope { organizationId: string; organizationName: string; timeZone: string }
interface Resolved { period: ReportPeriod; filters: AuditFilters; where: Prisma.AuditEventWhereInput; empty: boolean; hash: string }

@Injectable()
export class AuditViewerService {
  private readonly cursors = new Cursors(loadConfig().jwtAccessSecret)
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService, private readonly audit: AuditService) {}

  /** Organization admins only (D5.5-1, D5.5-4); the existing helper decides 403 / 404. */
  private async scope(me: CurrentUser, organizationId: string): Promise<Scope> {
    await this.access.adminOrg(me, organizationId)
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, timeZone: true } })
    return { organizationId, organizationName: org.name, timeZone: org.timeZone }
  }

  /** Validated filters → the WHERE clause (organization + allow-list always included). */
  private async resolve(scope: Scope, q: AuditFilters): Promise<Resolved> {
    let from = q.from
    let to = q.to
    if (from === undefined && to === undefined) {
      to = localDateOf(Date.now(), scope.timeZone)
      from = addDays(to, -29)
    }
    const period = parsePeriod(from, to, scope.timeZone)
    const actions = q.action ? (q.category && ACTION_CATEGORY[q.action] !== q.category ? [] : [q.action]) : q.category ? actionsOf(q.category) : ALLOWED_ACTIONS
    const and: Prisma.AuditEventWhereInput[] = [
      { organizationId: scope.organizationId, at: { gte: period.startUtc, lt: period.endUtc }, action: { in: actions } },
    ]
    let empty = actions.length === 0
    if (q.actorId) {
      // Platform staff cannot be singled out (D5.5-8): their id gives an empty result.
      if (await this.isPlatformStaff(q.actorId, scope.organizationId)) empty = true
      and.push({ actorId: q.actorId })
    }
    if (q.subjectId) and.push({ OR: [{ entityId: q.subjectId }, { relatedEntityId: q.subjectId }] })
    const hash = createHash('sha256').update(JSON.stringify([scope.organizationId, period.from, period.to, q.category ?? '', q.action ?? '', q.actorId ?? '', q.subjectId ?? ''])).digest('hex').slice(0, 24)
    return { period, filters: q, where: { AND: and }, empty, hash }
  }

  private async isPlatformStaff(userId: string, organizationId: string): Promise<boolean> {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, memberships: { where: { organizationId }, select: { role: true } }, platformManagerAssignment: { select: { id: true } } } })
    return !!u && staff(u.role, u.memberships.length > 0, !!u.platformManagerAssignment)
  }

  // ── WP-1: the list ─────────────────────────────────────────────────────────────────────────────────────────────

  async list(me: CurrentUser, organizationId: string, q: AuditFilters & { cursor?: string; limit?: unknown }): Promise<AuditList> {
    const scope = await this.scope(me, organizationId)
    const r = await this.resolve(scope, q)
    const take = clampLimit(q.limit, 50, 200)
    const after = this.after(me, r.hash, q.cursor)
    const rows = r.empty ? [] : await this.prisma.auditEvent.findMany({
      where: { AND: [r.where, ...(after ? [keysetBefore(after)] : [])] },
      select: SELECT,
      orderBy: [{ at: 'desc' }, { id: 'desc' }],
      take: take + 1,
    })
    const page = rows.slice(0, take)
    const last = page[page.length - 1]
    return {
      period: { from: r.period.from, to: r.period.to, timeZone: r.period.timeZone },
      filters: { category: q.category ?? null, action: q.action ?? null, actorId: q.actorId ?? null, subjectId: q.subjectId ?? null },
      generatedAt: new Date().toISOString(),
      items: await this.present(scope, page),
      nextCursor: rows.length > take && last ? this.cursors.encode(me.id, JSON.stringify({ k: r.hash, a: last.at.toISOString(), i: last.id })) : null,
      limitations: [...LIMITATIONS],
    }
  }

  private after(me: CurrentUser, hash: string, cursor: string | undefined): { at: Date; id: string } | null {
    const raw = this.cursors.require(me.id, cursor)
    if (raw === undefined) return null
    const p = (() => { try { return JSON.parse(raw) as { k?: unknown; a?: unknown; i?: unknown } } catch { return null } })()
    const at = p && typeof p.a === 'string' ? new Date(p.a) : null
    if (!p || p.k !== hash || !at || Number.isNaN(at.getTime()) || typeof p.i !== 'string') throw badRequest('That page link is not valid.')
    return { at, id: p.i }
  }

  // ── WP-2: one event ────────────────────────────────────────────────────────────────────────────────────────────

  async detail(me: CurrentUser, organizationId: string, eventId: string): Promise<AuditDetail> {
    const scope = await this.scope(me, organizationId)
    // Unknown, another organization's, excluded and non-allow-listed events all look the same: 404 (no enumeration).
    const row = await this.prisma.auditEvent.findFirst({ where: { id: eventId, organizationId, action: { in: ALLOWED_ACTIONS } }, select: SELECT })
    if (!row) throw notFound('That event')
    const pairAction = row.action === 'enrollment.transferred_out' ? 'enrollment.transferred_in' : row.action === 'enrollment.transferred_in' ? 'enrollment.transferred_out' : null
    const pair = pairAction && row.entityId
      ? await this.prisma.auditEvent.findFirst({ where: { organizationId, action: pairAction, entityId: row.entityId, at: row.at }, select: SELECT })
      : null
    const [item, pairItem] = await this.present(scope, pair ? [row, pair] : [row])
    const d = exportDetails(row)
    return { ...item, notRecorded: notRecorded(row.action as AllowedAction, row), pair: pair ? pairItem : null, export: d && { from: d.from, to: d.to, timeZone: d.timeZone, filters: d.filters } }
  }

  // ── presentation (shared by list, detail and export) ───────────────────────────────────────────────────────────

  private async present(scope: Scope, rows: Row[]): Promise<AuditItem[]> {
    if (!rows.length) return []
    const org = scope.organizationId
    const userIds = new Set<string>()
    const classIds = new Set<string>()
    const membershipIds = new Set<string>()
    const resourceIds = new Set<string>()
    for (const r of rows) {
      if (r.actorId) userIds.add(r.actorId)
      const st = subjectTypeOf(r.entity)
      if (r.entityId) (st === 'user' ? userIds : st === 'class' ? classIds : st === 'membership' ? membershipIds : st === 'curriculum_resource' ? resourceIds : new Set<string>()).add(r.entityId)
      const rt = relatedTypeOf(r.action)
      if (r.relatedEntityId) (rt === 'user' ? userIds : rt === 'class' ? classIds : new Set<string>()).add(r.relatedEntityId)
    }
    const [memberships, classes, resources] = await Promise.all([
      membershipIds.size ? this.prisma.membership.findMany({ where: { id: { in: [...membershipIds] }, organizationId: org }, select: { id: true, userId: true, role: true } }) : [],
      classIds.size ? this.prisma.classRoom.findMany({ where: { id: { in: [...classIds] }, organizationId: org }, select: { id: true, name: true, archivedAt: true } }) : [],
      resourceIds.size ? this.prisma.curriculumResource.findMany({ where: { id: { in: [...resourceIds] }, organizationId: org }, select: { id: true, title: true } }) : [],
    ])
    for (const m of memberships) userIds.add(m.userId)
    const users = userIds.size
      ? await this.prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, displayName: true, username: true, role: true, memberships: { where: { organizationId: org }, select: { role: true } }, platformManagerAssignment: { select: { id: true } } } })
      : []
    const userOf = new Map(users.map((u) => [u.id, u]))
    const isStaff = (id: string) => { const u = userOf.get(id); return !!u && staff(u.role, u.memberships.length > 0, !!u.platformManagerAssignment) }
    const memberOf = new Map(memberships.map((m) => [m.id, m]))
    const classOf = new Map(classes.map((c) => [c.id, c]))
    const resourceOf = new Map(resources.map((x) => [x.id, x]))

    const userLabel = (id: string | null): SubjectView => {
      if (!id) return { type: 'user', id: null, label: null, available: false }
      const u = userOf.get(id)
      if (!u) return { type: 'user', id, label: null, available: false }
      // A platform-staff person is never named in an organization view (D5.5-8).
      if (isStaff(id)) return { type: 'user', id: null, label: PLATFORM_ADMINISTRATOR, available: true }
      return { type: 'user', id, label: u.displayName, available: true }
    }
    const subjectOf = (r: Row): SubjectView => {
      const type = subjectTypeOf(r.entity)
      if (type === 'user') return userLabel(r.entityId)
      if (type === 'class') { const c = r.entityId ? classOf.get(r.entityId) : undefined; return { type, id: c ? c.id : null, label: c ? `${c.name}${c.archivedAt ? ' (archived)' : ''}` : null, available: !!c } }
      if (type === 'membership') {
        const m = r.entityId ? memberOf.get(r.entityId) : undefined
        const person = userLabel(m?.userId ?? r.relatedEntityId)
        return { type, id: null, label: person.available ? `${person.label}${m ? ` (${m.role})` : ''}` : 'a former member', available: person.available }
      }
      if (type === 'organization') return { type, id: null, label: scope.organizationName, available: true }
      if (type === 'curriculum_resource') { const x = r.entityId ? resourceOf.get(r.entityId) : undefined; return { type: 'resource', id: x ? x.id : null, label: x ? x.title : null, available: !!x } }
      return { type, id: null, label: null, available: false }
    }
    const relatedOf = (r: Row): SubjectView | null => {
      const type = relatedTypeOf(r.action)
      if (!type) return null
      if (!r.relatedEntityId) return { type, id: null, label: null, available: false }
      if (type === 'user') return userLabel(r.relatedEntityId)
      if (type === 'class') { const c = classOf.get(r.relatedEntityId); return { type, id: c ? c.id : null, label: c ? `${c.name}${c.archivedAt ? ' (archived)' : ''}` : null, available: !!c } }
      return { type, id: null, label: scope.organizationName, available: true }
    }
    const actorOf = (r: Row): ActorView => {
      if (!r.actorId) return { kind: 'not_recorded', userId: null, displayName: null, username: null }
      if (isStaff(r.actorId)) return { kind: 'platform_administrator', userId: null, displayName: null, username: null }
      const u = userOf.get(r.actorId)
      return u ? { kind: 'user', userId: u.id, displayName: u.displayName, username: u.username } : { kind: 'user', userId: null, displayName: null, username: null }
    }

    return rows.map((r) => {
      const action = r.action as AllowedAction
      const actor = actorOf(r)
      const subject = subjectOf(r)
      const related = relatedOf(r)
      const actorText = actor.kind === 'platform_administrator' ? PLATFORM_ADMINISTRATOR : actor.kind === 'not_recorded' ? NOT_RECORDED : actor.displayName ?? 'Someone no longer available'
      const d = exportDetails(r)
      const self = action === 'membership.removed' && !!r.actorId && r.actorId === (memberOf.get(r.entityId ?? '')?.userId ?? r.relatedEntityId)
      return {
        id: r.id,
        at: r.at.toISOString(),
        action,
        category: ACTION_CATEGORY[action],
        writeMode: writeModeOf(action),
        // Membership events written before P1 have no related user; the membership row (if it still exists) names them.
        description: describe(action, { actor: actorText, subject: subject.label ?? `a ${subject.type} ${UNAVAILABLE}`, related: related?.label ?? (action.startsWith('membership.') && subject.available ? subject.label : null), self }, d ? exportExtra(d) : {}),
        actor,
        subject,
        related,
      }
    })
  }

  // ── WP-8: CSV export and `audit.exported` (D5.5-15; §6.3.1) ────────────────────────────────────────────────────

  async export(me: CurrentUser, organizationId: string, q: AuditFilters, key: string | undefined): Promise<{ filename: string; body: Buffer; replay: boolean }> {
    // 1. Authorize, then validate the filters, the period and the Idempotency-Key — all before any data is read.
    const scope = await this.scope(me, organizationId)
    const r = await this.resolve(scope, q)
    if (typeof key !== 'string' || !KEY.test(key)) throw badRequest('An Idempotency-Key header (1–64 letters, digits or . _ : -) is required to export.', [{ field: 'Idempotency-Key', issue: 'missing or malformed' }])
    const path = `/organizations/${organizationId}/audit/export`
    const paramsHash = r.hash
    const marker = await this.prisma.idempotencyKey.findUnique({ where: { userId_key: { userId: me.id, key } } })
    if (marker) return this.replay(me, scope, r, marker, path, paramsHash)

    // 2. The snapshot boundary (database clock): this export, and every retry of it, reads only events strictly before
    //    it — so a retry returns the same range, and the file never contains its own `audit.exported` event.
    const asOf = (await this.prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0].now
    // 3. Build the complete file (cap 50,000 events) — before anything is recorded or sent.
    const body = await this.build(scope, r, asOf)
    // 4. Record the event and the idempotency marker in ONE transaction; a failure releases nothing.
    try {
      await this.prisma.$transaction(async (tx) => {
        const details: ExportDetails = { v: 1, from: r.period.from, to: r.period.to, timeZone: r.period.timeZone, filters: { category: q.category ?? null, action: q.action ?? null, actor: !!q.actorId, subject: !!q.subjectId } }
        const auditEventId = await this.audit.recordExport(tx, { actorId: me.id, organizationId, details })
        await tx.idempotencyKey.create({ data: { userId: me.id, key, method: 'GET', path, status: 200, response: { auditEventId, paramsHash, asOf: asOf.toISOString() } } })
      })
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // A simultaneous request with the same key won: this is the same operation (or a 409), never a second event.
        const winner = await this.prisma.idempotencyKey.findUnique({ where: { userId_key: { userId: me.id, key } } })
        if (winner) return this.replay(me, scope, r, winner, path, paramsHash)
      }
      throw new ApiError(500, 'export_not_recorded', 'The export was not recorded, so nothing was exported. Please try again.')
    }
    // 5. Only now is the file released.
    return { filename: filename(r.period), body, replay: false }
  }

  /** A retry of one export operation: same key and parameters → the same range again, and no new event. */
  private async replay(me: CurrentUser, scope: Scope, r: Resolved, marker: { method: string; path: string; response: Prisma.JsonValue }, path: string, paramsHash: string) {
    const m = (marker.response ?? {}) as { paramsHash?: unknown; asOf?: unknown }
    const asOf = typeof m.asOf === 'string' ? new Date(m.asOf) : null
    if (marker.method !== 'GET' || marker.path !== path || m.paramsHash !== paramsHash || !asOf || Number.isNaN(asOf.getTime())) {
      throw conflict('idempotency_key_reused', 'That Idempotency-Key was already used for a different request. Start a new download.')
    }
    return { filename: filename(r.period), body: await this.build(scope, r, asOf), replay: true }
  }

  private async build(scope: Scope, r: Resolved, asOf: Date): Promise<Buffer> {
    const rows: Row[] = []
    if (!r.empty) {
      let after: { at: Date; id: string } | null = null
      for (;;) {
        const page: Row[] = await this.prisma.auditEvent.findMany({
          where: { AND: [r.where, { at: { lt: asOf } }, ...(after ? [keysetBefore(after)] : [])] },
          select: SELECT,
          orderBy: [{ at: 'desc' }, { id: 'desc' }],
          take: EXPORT_PAGE,
        })
        rows.push(...page)
        if (rows.length > EXPORT_CAP) throw unprocessable('export_too_large', `An export can hold at most ${EXPORT_CAP.toLocaleString('en')} events. Narrow the period or the filters.`)
        if (page.length < EXPORT_PAGE) break
        const last = page[page.length - 1]
        after = { at: last.at, id: last.id }
      }
    }
    const zone = scope.timeZone
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    const fmt = (d: Date) => local.format(d).replace(',', '')
    const f = r.filters
    const filters = [
      f.category ? `category: ${CATEGORY_LABEL[f.category]}` : null,
      f.action ? `action: ${f.action}` : null,
      f.actorId ? 'actor filter applied' : null,
      f.subjectId ? 'subject filter applied' : null,
    ].filter(Boolean).join('; ') || 'none'
    const out: string[] = [
      '﻿',
      csvLine(['Report', 'Organization activity']),
      csvLine(['Organization', scope.organizationName]),
      csvLine(['Period', `${r.period.from} to ${r.period.to} (inclusive)`]),
      csvLine(['Time zone', zone]),
      csvLine(['Filters', filters]),
      csvLine(['Data as of (UTC)', asOf.toISOString()]),
      csvLine(['Generated at (UTC)', new Date().toISOString()]),
      '\r\n',
      csvLine(['Event id', `Time (${zone})`, 'Time (UTC)', 'Category', 'Action', 'Description', 'Actor', 'Subject type', 'Subject', 'Related type', 'Related subject', 'Recorded', 'Notes']),
    ]
    for (let i = 0; i < rows.length; i += 500) {
      const items = await this.present(scope, rows.slice(i, i + 500))
      items.forEach((it, j) => {
        const row = rows[i + j]
        const actor = it.actor.kind === 'platform_administrator' ? PLATFORM_ADMINISTRATOR : it.actor.kind === 'not_recorded' ? NOT_RECORDED : it.actor.displayName ?? UNAVAILABLE
        const cells: Cell[] = [
          it.id, fmt(new Date(it.at)), it.at, CATEGORY_LABEL[it.category], it.action, it.description, actor,
          it.subject.type, it.subject.label ?? UNAVAILABLE, it.related?.type ?? '', it.related ? it.related.label ?? UNAVAILABLE : '',
          it.writeMode === 'transactional' ? 'transactional' : 'best effort', notRecorded(it.action, row).join(' '),
        ]
        out.push(csvLine(cells))
      })
    }
    out.push('\r\n', csvLine(['What this log does not record']), ...LIMITATIONS.map((l) => csvLine([l])))
    return Buffer.from(out.join(''), 'utf8')
  }
}

/** Platform staff (D5.5-8): `platform_admin` always; `content_author` or a (current or former) Platform Manager when not a member. */
function staff(role: string, member: boolean, everManager: boolean): boolean {
  return role === 'platform_admin' || (!member && (role === 'content_author' || everManager))
}

const keysetBefore = (k: { at: Date; id: string }): Prisma.AuditEventWhereInput => ({ OR: [{ at: { lt: k.at } }, { at: k.at, id: { lt: k.id } }] })

const filename = (p: ReportPeriod) => `edubot-activity-${p.from}-to-${p.to}.csv`

function exportDetails(r: Row): ExportDetails | null {
  if (r.action !== 'audit.exported' || !r.details || typeof r.details !== 'object' || Array.isArray(r.details)) return null
  const d = r.details as unknown as ExportDetails
  return typeof d.from === 'string' && typeof d.to === 'string' && d.filters ? d : null
}

function exportExtra(d: ExportDetails): { period: string; filters?: string } {
  const f = [
    d.filters.category && isCategory(d.filters.category) ? CATEGORY_LABEL[d.filters.category] : null,
    d.filters.action && isAllowedAction(d.filters.action) ? d.filters.action : null,
    d.filters.actor ? 'an actor' : null,
    d.filters.subject ? 'a subject' : null,
  ].filter(Boolean).join('; ')
  return { period: `${d.from} – ${d.to}`, ...(f ? { filters: f } : {}) }
}

const isCategory = (c: string): c is Category => Object.prototype.hasOwnProperty.call(CATEGORY_LABEL, c)
