import { Controller, Get, Module } from '@nestjs/common'
import { ApiTags } from '@nestjs/swagger'
import { SkipThrottle } from '@nestjs/throttler'
import { Public } from '../common/auth'
import { PrismaService } from '../prisma/prisma.service'

@ApiTags('ops')
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  /** Liveness + readiness: the process answers and the database is reachable. */
  @Public()
  @SkipThrottle()
  @Get()
  async health(): Promise<{ status: 'ok' | 'degraded'; database: 'up' | 'down' }> {
    try {
      await this.prisma.$queryRaw`SELECT 1`
      return { status: 'ok', database: 'up' }
    } catch {
      return { status: 'degraded', database: 'down' }
    }
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
