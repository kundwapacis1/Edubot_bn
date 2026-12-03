// Learner AI data (ai-data-contract.md): datasets and experiments the learner saved. Training and inference never run
// here; they stay in the browser. Owner-only; an id owned by someone else looks like one that does not exist.
import { Body, Controller, Delete, Get, Headers, HttpCode, Injectable, Module, Param, Put, Query, type OnModuleInit } from '@nestjs/common'
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger'
import { Prisma } from '@prisma/client'
import { Me, type CurrentUser } from '../common/auth'
import { badRequest, conflict, notFound, unprocessable } from '../common/errors'
import { clampLimit, CLIENT_ID_PATTERN, sameJson } from '../common/util'
import { PrismaService } from '../prisma/prisma.service'
import { EntitySyncRegistry } from '../sync/entity-sync'
import { FeedService } from '../sync/feed.service'

export const MAX_COLUMNS = 20
export const MAX_ROWS = 5000
export const MAX_BYTES = 1024 * 1024
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8')
const json = (v: unknown) => v as Prisma.InputJsonValue

export function checkDataset(d: unknown): { name: string; description: string | null; columns: unknown[]; rows: unknown[]; label: string; features: string[]; normalized: unknown | null } {
  if (!isRec(d)) throw unprocessable('validation_failed', 'A dataset must be a document.')
  if (size(d) > MAX_BYTES) throw unprocessable('content_too_large', 'The dataset is larger than 1 MB.')
  const name = typeof d.name === 'string' ? d.name.trim().slice(0, 40) : ''
  if (!name) throw unprocessable('validation_failed', 'A dataset needs a name.')
  if (!Array.isArray(d.columns) || d.columns.length > MAX_COLUMNS || !d.columns.every((c) => isRec(c) && typeof c.name === 'string' && (c.kind === 'number' || c.kind === 'text'))) throw unprocessable('validation_failed', `A dataset has up to ${MAX_COLUMNS} columns, each with a name and a kind.`)
  if (!Array.isArray(d.rows) || d.rows.length > MAX_ROWS || !d.rows.every(isRec)) throw unprocessable('validation_failed', `A dataset has up to ${MAX_ROWS} rows.`)
  if (typeof d.label !== 'string') throw unprocessable('validation_failed', 'A dataset needs its answer column.')
  if (!Array.isArray(d.features) || !d.features.every((f) => typeof f === 'string')) throw unprocessable('validation_failed', 'A dataset needs its clue columns.')
  return { name, description: typeof d.description === 'string' ? d.description.slice(0, 400) : null, columns: d.columns, rows: d.rows, label: d.label, features: d.features as string[], normalized: isRec(d.normalized) ? d.normalized : null }
}

@Injectable()
export class AiService implements OnModuleInit {
  constructor(private readonly prisma: PrismaService, private readonly registry: EntitySyncRegistry, private readonly feed: FeedService) {}

  onModuleInit(): void {
    this.registry.register('dataset', {
      push: async (me, op) => {
        if (op.action === 'delete') { await this.deleteDataset(me, op.entityId, true); return { opId: op.opId, status: 'applied' } }
        const r = await this.saveDataset(me, op.entityId, op.payload, op.baseRevision, true)
        return r.conflictCopyId ? { opId: op.opId, status: 'conflict', revision: r.revision, conflictVersionId: r.conflictCopyId } : { opId: op.opId, status: 'applied', revision: r.revision }
      },
      snapshot: async (me) => (await this.prisma.dataset.findMany({ where: { ownerId: me.id, deletedAt: null } })).map((d) => ({ entity: 'dataset', entityId: d.id, action: 'upsert' as const, revision: d.revision, data: this.datasetView(d) })),
      load: async (me, id) => {
        const d = await this.prisma.dataset.findFirst({ where: { id, ownerId: me.id, deletedAt: null } })
        return d ? { entity: 'dataset', entityId: id, action: 'upsert', revision: d.revision, data: this.datasetView(d) } : { entity: 'dataset', entityId: id, action: 'delete' }
      },
    })
    this.registry.register('experiment', {
      push: async (me, op) => {
        if (op.action === 'delete') { await this.deleteExperiment(me, op.entityId, true); return { opId: op.opId, status: 'applied' } }
        const r = await this.saveExperiment(me, op.entityId, op.payload)
        return { opId: op.opId, status: 'applied', revision: r.revision }
      },
      snapshot: async (me) => (await this.prisma.experiment.findMany({ where: { ownerId: me.id } })).map((e) => ({ entity: 'experiment', entityId: e.id, action: 'upsert' as const, revision: e.revision, data: this.experimentView(e) })),
      load: async (me, id) => {
        const e = await this.prisma.experiment.findFirst({ where: { id, ownerId: me.id } })
        return e ? { entity: 'experiment', entityId: id, action: 'upsert', revision: e.revision, data: this.experimentView(e) } : { entity: 'experiment', entityId: id, action: 'delete' }
      },
    })
  }

  datasetView(d: { id: string; name: string; description: string | null; columns: unknown; rows: unknown; label: string; features: string[]; normalized: unknown; revision: number; updatedAt: Date }) {
    return { id: d.id, name: d.name, description: d.description, columns: d.columns, rows: d.rows, label: d.label, features: d.features, normalized: d.normalized, revision: d.revision, updatedAt: d.updatedAt.toISOString() }
  }

  experimentView(e: { id: string; name: string; datasetSnapshot: unknown; program: unknown; modelType: string; results: unknown; accuracy: number | null; revision: number; updatedAt: Date }) {
    return { id: e.id, name: e.name, dataset: e.datasetSnapshot, blocks: e.program, modelType: e.modelType, results: e.results, accuracy: e.accuracy, revision: e.revision, updatedAt: e.updatedAt.toISOString() }
  }

  /**
   * Create or replace the caller's dataset. A stale write (from another device) never overwrites: the incoming copy is
   * saved as a separate dataset named "… (other device)" (conflict-strategy.md).
   */
  async saveDataset(me: CurrentUser, id: string, body: unknown, baseRevision?: number, viaSync = false) {
    if (!CLIENT_ID_PATTERN.test(id)) throw badRequest('That dataset id is not valid.')
    const d = checkDataset(body)
    const existing = await this.prisma.dataset.findUnique({ where: { id } })
    if (existing && existing.ownerId !== me.id) throw notFound('That dataset')
    const data = { name: d.name, description: d.description, columns: json(d.columns), rows: json(d.rows), label: d.label, features: d.features, normalized: d.normalized === null ? Prisma.JsonNull : json(d.normalized), sizeBytes: size(body) }
    if (existing && !existing.deletedAt && baseRevision !== undefined && baseRevision < existing.revision && !sameJson([existing.columns, existing.rows], [d.columns, d.rows])) {
      if (!viaSync) throw conflict('stale_revision', 'This dataset was changed somewhere else.', { revision: existing.revision })
      const copyId = `${id}_c${existing.revision}`.slice(0, 70)
      await this.prisma.$transaction(async (t) => {
        const copy = await t.dataset.upsert({ where: { id: copyId }, create: { id: copyId, ownerId: me.id, ...data, name: `${d.name} (other device)`.slice(0, 40) }, update: {} })
        await this.feed.record(t, { entity: 'dataset', entityId: copyId, action: 'upsert', revision: copy.revision, userIds: [me.id] })
      })
      return { revision: existing.revision, conflictCopyId: copyId }
    }
    const row = await this.prisma.$transaction(async (t) => {
      const r = existing
        ? await t.dataset.update({ where: { id }, data: { ...data, deletedAt: null, revision: { increment: 1 } } })
        : await t.dataset.create({ data: { id, ownerId: me.id, ...data } })
      await this.feed.record(t, { entity: 'dataset', entityId: id, action: 'upsert', revision: r.revision, userIds: [me.id] })
      return r
    })
    return { revision: row.revision, conflictCopyId: null as string | null }
  }

  async deleteDataset(me: CurrentUser, id: string, quiet = false) {
    const count = await this.prisma.$transaction(async (t) => {
      const r = await t.dataset.updateMany({ where: { id, ownerId: me.id, deletedAt: null }, data: { deletedAt: new Date() } })
      if (r.count) await this.feed.record(t, { entity: 'dataset', entityId: id, action: 'delete', userIds: [me.id] })
      return r.count
    })
    if (!count && !quiet) throw notFound('That dataset')
  }

  async deleteExperiment(me: CurrentUser, id: string, quiet = false) {
    const count = await this.prisma.$transaction(async (t) => {
      const r = await t.experiment.deleteMany({ where: { id, ownerId: me.id } })
      if (r.count) await this.feed.record(t, { entity: 'experiment', entityId: id, action: 'delete', userIds: [me.id] })
      return r.count
    })
    if (!count && !quiet) throw notFound('That experiment')
  }

  async saveExperiment(me: CurrentUser, id: string, body: unknown) {
    if (!CLIENT_ID_PATTERN.test(id)) throw badRequest('That experiment id is not valid.')
    if (!isRec(body) || typeof body.name !== 'string' || !isRec(body.dataset) || !isRec(body.blocks) || typeof body.modelType !== 'string') throw unprocessable('validation_failed', 'An experiment needs a name, its dataset, its program and its model type.')
    if (size(body) > MAX_BYTES * 2) throw unprocessable('content_too_large', 'The experiment is too large.')
    checkDataset(body.dataset)
    const existing = await this.prisma.experiment.findUnique({ where: { id } })
    if (existing && existing.ownerId !== me.id) throw notFound('That experiment')
    const data = { name: body.name.slice(0, 80), datasetSnapshot: json(body.dataset), program: json(body.blocks), modelType: body.modelType.slice(0, 24), results: json(body.results ?? {}), accuracy: typeof body.accuracy === 'number' ? body.accuracy : null }
    return this.prisma.$transaction(async (t) => {
      const e = existing
        ? await t.experiment.update({ where: { id }, data: { ...data, revision: { increment: 1 } } })
        : await t.experiment.create({ data: { id, ownerId: me.id, ...data } })
      await this.feed.record(t, { entity: 'experiment', entityId: id, action: 'upsert', revision: e.revision, userIds: [me.id] })
      return e
    })
  }
}

@ApiTags('ai')
@ApiBearerAuth()
@Controller()
export class AiController {
  constructor(private readonly svc: AiService, private readonly prisma: PrismaService) {}

  @Get('datasets')
  async datasets(@Me() me: CurrentUser, @Query('limit') limit?: string) {
    const rows = await this.prisma.dataset.findMany({ where: { ownerId: me.id, deletedAt: null }, orderBy: { updatedAt: 'desc' }, take: clampLimit(limit, 50, 200) })
    return { items: rows.map((d) => ({ id: d.id, name: d.name, description: d.description, label: d.label, features: d.features, revision: d.revision, rowCount: Array.isArray(d.rows) ? d.rows.length : 0, updatedAt: d.updatedAt.toISOString() })), nextCursor: null }
  }

  @Get('datasets/:datasetId')
  async dataset(@Me() me: CurrentUser, @Param('datasetId') id: string) {
    const d = await this.prisma.dataset.findFirst({ where: { id, ownerId: me.id, deletedAt: null } })
    if (!d) throw notFound('That dataset')
    return this.svc.datasetView(d)
  }

  @Put('datasets/:datasetId')
  async saveDataset(@Me() me: CurrentUser, @Param('datasetId') id: string, @Body() body: Record<string, unknown>, @Headers('if-match') match?: string) {
    const base = match !== undefined ? Number(match.replace(/"/g, '')) : undefined
    const r = await this.svc.saveDataset(me, id, body, Number.isInteger(base) ? base : undefined)
    return { revision: r.revision, updatedAt: new Date().toISOString() }
  }

  @HttpCode(204)
  @Delete('datasets/:datasetId')
  async deleteDataset(@Me() me: CurrentUser, @Param('datasetId') id: string): Promise<void> {
    await this.svc.deleteDataset(me, id)
  }

  @Get('experiments')
  async experiments(@Me() me: CurrentUser, @Query('limit') limit?: string) {
    const rows = await this.prisma.experiment.findMany({ where: { ownerId: me.id }, orderBy: { updatedAt: 'desc' }, take: clampLimit(limit, 50, 200) })
    return { items: rows.map((e) => ({ id: e.id, name: e.name, modelType: e.modelType, accuracy: e.accuracy, revision: e.revision, updatedAt: e.updatedAt.toISOString() })), nextCursor: null }
  }

  @Put('experiments/:experimentId')
  async saveExperiment(@Me() me: CurrentUser, @Param('experimentId') id: string, @Body() body: Record<string, unknown>) {
    const e = await this.svc.saveExperiment(me, id, body)
    return { revision: e.revision, updatedAt: e.updatedAt.toISOString() }
  }

  @HttpCode(204)
  @Delete('experiments/:experimentId')
  async deleteExperiment(@Me() me: CurrentUser, @Param('experimentId') id: string): Promise<void> {
    await this.svc.deleteExperiment(me, id)
  }
}

@Module({ controllers: [AiController], providers: [AiService] })
export class AiModule {}
