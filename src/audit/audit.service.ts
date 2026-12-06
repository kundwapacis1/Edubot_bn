// Append-only security log (security.md): sign-ins, credential resets, membership and visibility changes, deletions.
// Never contains content, passwords, PINs, tokens or join codes. The application only ever inserts rows: nothing
// updates or deletes them, and no route reads or writes them on a caller's behalf.
import { Global, Injectable, Logger, Module } from '@nestjs/common'
import type { Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { PrismaService } from '../prisma/prisma.service'
import { newId } from '../common/util'
import { safeErrorInfo } from '../common/safe-error'

/**
 * Learner and class lifecycle events (Phase 5.3 WP-1). Each action has a fixed primary subject (`entity`, id in
 * `entityId`) and a fixed related subject (id in `relatedEntityId`), so a caller cannot record a mismatched type.
 * The action name says what changed; no further metadata is stored.
 */
export const LIFECYCLE_EVENTS = {
  'enrollment.joined': { entity: 'user', related: 'class' },
  'enrollment.rejoined': { entity: 'user', related: 'class' },
  'enrollment.removed': { entity: 'user', related: 'class' },
  'enrollment.left': { entity: 'user', related: 'class' },
  // A transfer (WP-5) is two events written in one transaction with the same `at`: out of the source class, into the
  // destination class. Together they name the learner and both classes without a further column.
  'enrollment.transferred_out': { entity: 'user', related: 'class' },
  'enrollment.transferred_in': { entity: 'user', related: 'class' },
  'class.archived': { entity: 'class', related: 'organization' },
  'class.restored': { entity: 'class', related: 'organization' },
  'class.code_rotated': { entity: 'class', related: 'organization' },
  'class.join_code_enabled': { entity: 'class', related: 'organization' },
  'class.join_code_disabled': { entity: 'class', related: 'organization' },
  'class.sign_in_enabled': { entity: 'class', related: 'organization' },
  'class.sign_in_disabled': { entity: 'class', related: 'organization' },
} as const satisfies Record<string, { entity: string; related: string }>
export type LifecycleAction = keyof typeof LIFECYCLE_EVENTS

export interface LifecycleEvent {
  action: LifecycleAction
  /** The authenticated caller (never a value from the request body). */
  actorId: string
  /** The primary subject: the learner for enrollment.*, the class for class.*. */
  entityId: string
  /** The related subject: the class for enrollment.*, the organization for class.*. */
  relatedEntityId: string
  organizationId: string
  /** Optional explicit time, so that the two events of one transfer carry the same `at` (database time otherwise). */
  at?: Date
}

@Injectable()
export class AuditService {
  private readonly log = new Logger('Audit')
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Best effort, after the action (sign-ins, membership changes and other non-lifecycle events). `relatedEntityId`
   * (Phase 5.5 WP-4, D5.5-7): the person a membership or co-teacher event concerns (P1, P3); omitted elsewhere.
   */
  async record(e: { actorId?: string | null; action: string; entity: string; entityId?: string | null; relatedEntityId?: string | null; organizationId?: string | null; ip?: string | null }): Promise<void> {
    try {
      await this.prisma.auditEvent.create({
        data: {
          id: newId('aud'), actorId: e.actorId ?? null, action: e.action.slice(0, 60), entity: e.entity.slice(0, 32), entityId: e.entityId ?? null,
          ...(e.relatedEntityId ? { relatedEntityId: e.relatedEntityId } : {}),
          organizationId: e.organizationId ?? null, ipHash: e.ip ? createHash('sha256').update(e.ip).digest('hex').slice(0, 32) : null,
        },
      })
    } catch (err) {
      // Auditing must never break the action itself; the failure is logged for operators.
      this.log.error(`could not write an audit event ${JSON.stringify(safeErrorInfo(err, { stack: true }))}`)
    }
  }

  /**
   * A lifecycle event, written in the SAME transaction as the change it records (Phase 5.3 WP-1, decision 8): both
   * commit or neither does. A failure is not swallowed — it fails the transaction and so rolls the change back.
   * Call it only after the change has been made in `tx`, and only when something actually changed.
   */
  async recordLifecycle(tx: Prisma.TransactionClient, e: LifecycleEvent): Promise<void> {
    await tx.auditEvent.create({
      data: {
        id: newId('aud'), actorId: e.actorId, action: e.action, entity: LIFECYCLE_EVENTS[e.action].entity, entityId: e.entityId,
        relatedEntityId: e.relatedEntityId, organizationId: e.organizationId, ...(e.at ? { at: e.at } : {}),
      },
    })
  }

  /**
   * `audit.exported` (Phase 5.5 WP-8, D5.5-15): STRICT — written in the caller's transaction and never swallowed, so an
   * export whose event cannot be stored is not released. No IP is ever recorded. `details` holds only the export's
   * period, time zone, allow-listed category and action codes, and whether an actor or subject filter was applied.
   */
  async recordExport(tx: Prisma.TransactionClient, e: { actorId: string; organizationId: string; details: ExportDetails }): Promise<string> {
    const id = newId('aud')
    const d = e.details
    const details: ExportDetails = {
      v: 1, from: d.from, to: d.to, timeZone: d.timeZone,
      filters: { category: d.filters.category ?? null, action: d.filters.action ?? null, actor: !!d.filters.actor, subject: !!d.filters.subject },
    }
    await tx.auditEvent.create({
      data: { id, actorId: e.actorId, action: 'audit.exported', entity: 'organization', entityId: e.organizationId, organizationId: e.organizationId, details: details as unknown as Prisma.InputJsonValue },
    })
    return id
  }
}

/** The fixed `details` shape of `audit.exported` (D5.5-15). No ids, names, rows or free text. */
export interface ExportDetails {
  v: 1
  from: string
  to: string
  timeZone: string
  filters: { category: string | null; action: string | null; actor: boolean; subject: boolean }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
