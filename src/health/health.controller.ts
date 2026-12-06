import { Controller, Get, Module } from '@nestjs/common'
import { ApiTags } from '@nestjs/swagger'
import { SkipThrottle } from '@nestjs/throttler'
import { Public } from '../common/auth'
import { PrismaService } from '../prisma/prisma.service'
import { SchemaCheck } from './schema-check'

@ApiTags('ops')
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService, private readonly schema: SchemaCheck) {}

  /**
   * Liveness + readiness: the process answers, the database is reachable, and the application's tables are there and
   * usable. Which tables are missing is logged by the server (SchemaCheck), never returned to a caller.
   */
  @Public()
  @SkipThrottle()
  @Get()
  async health(): Promise<{ status: 'ok' | 'degraded'; database: 'up' | 'down'; schema: 'ready' | 'not_ready' | 'unknown' }> {
    try {
      await this.prisma.$queryRaw`SELECT 1`
    } catch {
      return { status: 'degraded', database: 'down', schema: 'unknown' }
    }
    const ready = (await this.schema.check()).ready
    return { status: ready ? 'ok' : 'degraded', database: 'up', schema: ready ? 'ready' : 'not_ready' }
  }
}

@Module({ controllers: [HealthController], providers: [SchemaCheck], exports: [SchemaCheck] })
export class HealthModule {}
