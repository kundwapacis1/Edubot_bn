// Modules that sync more than projects (submissions, lesson progress, challenge progress, achievements, AI data) register
// here, so there is one /sync endpoint and one set of rules (idempotency, scope, per-operation results).
import { Global, Injectable, Module } from '@nestjs/common'
import type { CurrentUser } from '../common/auth'
import type { PullChange, PushOperation, PushResult } from './sync.service'

export interface EntitySyncHandler {
  /** Apply one pushed operation for this entity (authorized like the REST call it stands for). */
  push(me: CurrentUser, op: PushOperation): Promise<PushResult>
  /** Everything of this entity the user can see, for a first (snapshot) sync. */
  snapshot?(me: CurrentUser): Promise<PullChange[]>
  /** The current state of one entity for a feed row. */
  load?(me: CurrentUser, entityId: string, action: string): Promise<PullChange | null>
}

@Injectable()
export class EntitySyncRegistry {
  private handlers = new Map<string, EntitySyncHandler>()

  register(entity: string, handler: EntitySyncHandler): void {
    this.handlers.set(entity, handler)
  }

  get(entity: string): ((me: CurrentUser, op: PushOperation) => Promise<PushResult>) | undefined {
    const h = this.handlers.get(entity)
    return h ? (me, op) => h.push(me, op) : undefined
  }

  /** User-level entities are sent once, with the first snapshot page. */
  async snapshot(me: CurrentUser, firstPage: boolean): Promise<PullChange[]> {
    if (!firstPage) return []
    const out: PullChange[] = []
    for (const h of this.handlers.values()) if (h.snapshot) out.push(...(await h.snapshot(me)))
    return out
  }

  async load(me: CurrentUser, entity: string, entityId: string, action: string): Promise<PullChange | null> {
    const h = this.handlers.get(entity)
    return h?.load ? h.load(me, entityId, action) : null
  }
}

@Global()
@Module({ providers: [EntitySyncRegistry], exports: [EntitySyncRegistry] })
export class EntitySyncModule {}
