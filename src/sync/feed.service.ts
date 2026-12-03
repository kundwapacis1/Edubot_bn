// The change feed behind GET /sync/pull: one row per change per user who may see it. Written in the same transaction as
// the change itself, so a pull can never miss a committed change.
//
// Ordering: `seq` comes from a sequence, which hands out numbers at insert time, not at commit time. Without care a
// transaction holding seq 10 could commit after another holding seq 11; a pull in between would move its cursor past
// 10 and never deliver it. Every feed write therefore takes one transaction-scoped advisory lock just before inserting,
// held until commit, so feed rows commit in seq order. Feed rows are written last in each transaction, so the lock is
// held only for the commit itself.
import { Global, Injectable, Module } from '@nestjs/common'
import type { FeedAction, Prisma } from '@prisma/client'
import { PrismaService } from '../prisma/prisma.service'

export type Tx = Prisma.TransactionClient

/** Any 64-bit constant; it only has to be the same for every feed writer. */
const FEED_LOCK = 7_316_001

export interface FeedEntry { entity: string; entityId: string; action: FeedAction; revision?: number | null; userIds: string[] }

@Injectable()
export class FeedService {
  /** Record a change. Pass the transaction that made the change; given the plain client, a short transaction is opened. */
  async record(tx: Tx | PrismaService, e: FeedEntry): Promise<void> {
    const users = [...new Set(e.userIds)]
    if (!users.length) return
    const write = async (t: Tx) => {
      await t.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${FEED_LOCK})`
      await t.syncChange.createMany({ data: users.map((u) => ({ entity: e.entity, entityId: e.entityId, action: e.action, revision: e.revision ?? null, scopeUserId: u })) })
    }
    if ('$transaction' in tx) await tx.$transaction(write)
    else await write(tx)
  }

  /** Everyone who may see a project's changes: the owner and its members. */
  async projectAudience(tx: Tx | PrismaService, projectId: string): Promise<string[]> {
    const p = await tx.project.findUnique({ where: { id: projectId }, include: { members: true } })
    return p ? [p.ownerId, ...p.members.map((m) => m.userId)] : []
  }
}

@Global()
@Module({ providers: [FeedService], exports: [FeedService] })
export class FeedModule {}
