// Retention of the records that only exist to make synchronization and retries safe (sync-contract.md §3 and §5,
// api-conventions.md §3). Nothing a learner or teacher made is touched: projects, versions (conflict copies included),
// progress, submissions and AI data are never deleted here, and a device's queued or unconfirmed work lives on the device,
// not in these tables.
//
//   SyncChange      the pull feed               kept SYNC_RETENTION_DAYS (≥ 30); the deleted range is recorded as a
//                                               watermark, so an older cursor answers 410 instead of silently skipping
//   SyncOperation   push answers by (user, opId) kept SYNC_RETENTION_DAYS (≥ 30)
//   IdempotencyKey  REST Idempotency-Key answers kept IDEMPOTENCY_RETENTION_HOURS (≥ 24)
//
// Schedule: one in-process timer (v1 runs one API process; no job platform). Every step deletes by a condition and
// raises the watermark with GREATEST, so a repeated, overlapping or interrupted run is harmless. `npm run retention`
// runs it once by hand (`-- --dry-run` only counts).
import { Global, Injectable, Logger, Module, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common'
import { loadConfig } from '../config/config'
import { PrismaService } from '../prisma/prisma.service'
import { safeErrorInfo, safeErrorLabel } from '../common/safe-error'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The first scheduled run waits a little after start-up, so it never competes with the boot itself. */
const FIRST_RUN_DELAY_MS = 60_000

export interface RetentionStep { deleted: number; cutoff: string }
export interface RetentionReport {
  dryRun: boolean
  startedAt: string
  durationMs: number
  syncFeed?: RetentionStep & { prunedThroughSeq: string }
  syncOperations?: RetentionStep
  idempotencyKeys?: RetentionStep
  /** Steps that failed (the others still ran). Empty when everything succeeded. */
  failed: { step: string; error: string }[]
}

@Injectable()
export class RetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Retention')
  private readonly config = loadConfig()
  private timers: ReturnType<typeof setTimeout>[] = []
  private running: Promise<RetentionReport> | null = null

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    const minutes = this.config.retentionIntervalMinutes
    if (!minutes) return
    const tick = () => { void this.runOnce().catch(() => undefined) }
    const first = setTimeout(tick, FIRST_RUN_DELAY_MS)
    const every = setInterval(tick, minutes * 60_000)
    // The job never keeps the process alive on its own.
    first.unref(); every.unref()
    this.timers = [first, every]
    this.log.log(JSON.stringify({ event: 'retention.scheduled', everyMinutes: minutes, syncRetentionDays: this.config.syncRetentionDays, idempotencyRetentionHours: this.config.idempotencyRetentionHours }))
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
  }

  /** Run every step once. A run already in progress is joined, not started twice. */
  runOnce(opts: { now?: Date; dryRun?: boolean } = {}): Promise<RetentionReport> {
    if (this.running) return this.running
    this.running = this.run(opts.now ?? new Date(), opts.dryRun === true).finally(() => { this.running = null })
    return this.running
  }

  private async run(now: Date, dryRun: boolean): Promise<RetentionReport> {
    const started = Date.now()
    const report: RetentionReport = { dryRun, startedAt: now.toISOString(), durationMs: 0, failed: [] }
    const step = async <K extends 'syncFeed' | 'syncOperations' | 'idempotencyKeys'>(name: K, fn: () => Promise<NonNullable<RetentionReport[K]>>) => {
      try {
        report[name] = await fn()
      } catch (err) {
        // One failing step never stops the others; the next run tries again. The report keeps a short label; the
        // operator log gets the safe details (code, table/column, SQLSTATE, hint, code locations), never the message.
        report.failed.push({ step: name, error: safeErrorLabel(err) })
        this.log.error(JSON.stringify({ event: 'retention.step_failed', step: name, dryRun, error: safeErrorInfo(err, { stack: true }) }))
      }
    }
    await step('syncFeed', () => this.pruneSyncFeed(now, dryRun))
    await step('syncOperations', () => this.pruneSyncOperations(now, dryRun))
    await step('idempotencyKeys', () => this.pruneIdempotencyKeys(now, dryRun))
    report.durationMs = Date.now() - started
    const line = JSON.stringify({ event: report.failed.length ? 'retention.failed' : 'retention.completed', ...report })
    if (report.failed.length) this.log.error(line)
    else this.log.log(line)
    return report
  }

  /**
   * Delete feed rows older than the retention period. Only a contiguous oldest range is deleted (every row up to the
   * first one still inside the period), and the end of that range is recorded in the same transaction: a cursor below
   * it can no longer be honoured, even once no row is left at all.
   */
  async pruneSyncFeed(now: Date, dryRun = false): Promise<RetentionStep & { prunedThroughSeq: string }> {
    const cutoff = new Date(now.getTime() - this.config.syncRetentionDays * DAY)
    return this.prisma.$transaction(async (t) => {
      const firstKept = (await t.syncChange.aggregate({ _min: { seq: true }, where: { at: { gte: cutoff } } }))._min.seq
      const through = (await t.syncChange.aggregate({ _max: { seq: true }, where: { at: { lt: cutoff }, ...(firstKept !== null ? { seq: { lt: firstKept } } : {}) } }))._max.seq
      const before = (await t.syncFeedState.findUnique({ where: { id: 1 } }))?.prunedThroughSeq ?? 0n
      if (through === null || through <= before) return { deleted: 0, cutoff: cutoff.toISOString(), prunedThroughSeq: String(before) }
      if (dryRun) return { deleted: await t.syncChange.count({ where: { seq: { lte: through } } }), cutoff: cutoff.toISOString(), prunedThroughSeq: String(before) }
      const { count } = await t.syncChange.deleteMany({ where: { seq: { lte: through } } })
      // GREATEST: an overlapping run can never move the watermark back.
      await t.$executeRaw`INSERT INTO "SyncFeedState" ("id", "prunedThroughSeq", "prunedAt") VALUES (1, ${through}, ${now})
        ON CONFLICT ("id") DO UPDATE SET "prunedThroughSeq" = GREATEST("SyncFeedState"."prunedThroughSeq", EXCLUDED."prunedThroughSeq"), "prunedAt" = EXCLUDED."prunedAt"`
      return { deleted: count, cutoff: cutoff.toISOString(), prunedThroughSeq: String(through) }
    })
  }

  /** Push answers older than the retention period. A device resending such an old opId is judged again (every operation is safe to repeat). */
  async pruneSyncOperations(now: Date, dryRun = false): Promise<RetentionStep> {
    const cutoff = new Date(now.getTime() - this.config.syncRetentionDays * DAY)
    const where = { receivedAt: { lt: cutoff } }
    const deleted = dryRun ? await this.prisma.syncOperation.count({ where }) : (await this.prisma.syncOperation.deleteMany({ where })).count
    return { deleted, cutoff: cutoff.toISOString() }
  }

  /** REST Idempotency-Key answers older than the documented 24 hours (never younger). */
  async pruneIdempotencyKeys(now: Date, dryRun = false): Promise<RetentionStep> {
    const cutoff = new Date(now.getTime() - this.config.idempotencyRetentionHours * HOUR)
    const where = { createdAt: { lt: cutoff } }
    const deleted = dryRun ? await this.prisma.idempotencyKey.count({ where }) : (await this.prisma.idempotencyKey.deleteMany({ where })).count
    return { deleted, cutoff: cutoff.toISOString() }
  }
}

@Global()
@Module({ providers: [RetentionService], exports: [RetentionService] })
export class RetentionModule {}
