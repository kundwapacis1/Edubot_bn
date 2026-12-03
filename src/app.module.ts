// The EduBot API: one NestJS process, one module per area (ADR-002, docs/architecture/backend-module-map.md).
import { Module } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import { scaled } from './common/rateLimit'
import { AccessGuard } from './common/auth'
import { AccessModule } from './common/access'
import { PrismaModule } from './prisma/prisma.service'
import { AuditModule } from './audit/audit.service'
import { HealthModule } from './health/health.controller'
import { AuthModule } from './auth/auth.controller'
import { UsersModule } from './users/users.controller'
import { OrganizationsModule } from './organizations/organizations.controller'
import { ClassesModule } from './classes/classes.controller'
import { ProjectsModule } from './projects/projects.controller'
import { FeedModule } from './sync/feed.service'
import { EntitySyncModule } from './sync/entity-sync'
import { SyncModule } from './sync/sync.controller'
import { AssignmentsModule } from './assignments/assignments.module'
import { ProgressModule } from './progress/progress.module'
import { ChallengesModule } from './challenges/challenges.module'
import { AiModule } from './ai/ai.module'
import { RetentionModule } from './retention/retention.service'
import { ResourcesModule } from './resources/resources.module'
import { ReportsModule } from './reports/reports.module'
import { AuditViewerModule } from './audit/audit-viewer.controller'

@Module({
  imports: [
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: scaled(300) }]),
    PrismaModule, AuditModule, AccessModule, FeedModule, EntitySyncModule,
    HealthModule, AuthModule, UsersModule, OrganizationsModule, ClassesModule, ProjectsModule, SyncModule,
    AssignmentsModule, ProgressModule, ChallengesModule, AiModule, RetentionModule, ResourcesModule, ReportsModule,
    AuditViewerModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
export class AppModule {}
