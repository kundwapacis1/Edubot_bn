// Serializes changes to who runs an organization (Phase 5.1): admin roles, membership removal and class teachers.
// The "keep at least one admin" and "keep at least one teacher per class" rules are count-then-write; two concurrent
// requests could each count two and each remove one. Every such change therefore runs in a transaction that first takes
// a transaction-scoped advisory lock for its organization (released at commit or rollback; the same mechanism as the
// sync feed, sync/feed.service.ts), so the second request counts after the first has committed. No schema change.
import type { Prisma } from '@prisma/client'

/** Lock namespace (first key of the two-key advisory lock); any constant unique within the application. */
const STAFF_LOCK = 7_316_002

export async function lockOrganizationStaff(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${STAFF_LOCK}::int4, hashtext(${organizationId}::text))`
}
