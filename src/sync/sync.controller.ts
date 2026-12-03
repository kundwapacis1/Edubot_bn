import { Body, Controller, Get, HttpCode, Module, Post, Query } from '@nestjs/common'
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { RateLimit } from '../common/rateLimit'
import { Type } from 'class-transformer'
import { ArrayMaxSize, IsDefined, IsIn, IsInt, IsOptional, IsString, Length, Min, ValidateNested } from 'class-validator'
import { Me, type CurrentUser } from '../common/auth'
import { clampLimit } from '../common/util'
import { ProjectsModule } from '../projects/projects.controller'
import { SyncService } from './sync.service'

export class PushOperationDto {
  @ApiProperty() @IsString() @Length(1, 64) opId!: string
  @ApiProperty() @IsString() @Length(1, 32) entity!: string
  @ApiProperty() @IsString() @Length(1, 120) entityId!: string
  @ApiProperty({ enum: ['create', 'update', 'delete'] }) @IsIn(['create', 'update', 'delete']) action!: 'create' | 'update' | 'delete'
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) baseRevision?: number
  @ApiProperty() @IsInt() @Min(0) clientRevision!: number
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 40) clientAt?: string
  @ApiPropertyOptional() @IsOptional() payload?: unknown
}

export class PushDto {
  @ApiProperty() @IsString() @Length(1, 64) deviceId!: string
  @ApiProperty({ type: [PushOperationDto] }) @IsDefined() @ValidateNested({ each: true }) @Type(() => PushOperationDto) @ArrayMaxSize(100) operations!: PushOperationDto[]
}

@ApiTags('sync')
@ApiBearerAuth()
@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  /** Apply queued operations; one result per operation, in order. Repeats are recognised by opId and change nothing. */
  @RateLimit(60, 60_000)
  @HttpCode(200)
  @Post('push')
  async push(@Me() me: CurrentUser, @Body() dto: PushDto) {
    return { serverTime: new Date().toISOString(), results: await this.sync.push(me, dto.deviceId, dto.operations) }
  }

  /** Changes visible to the caller after a cursor (no cursor: a snapshot first). 410 = start again without a cursor. */
  @Get('pull')
  pull(@Me() me: CurrentUser, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.sync.pull(me, cursor || undefined, clampLimit(limit, 200, 500))
  }
}

@Module({ imports: [ProjectsModule], controllers: [SyncController], providers: [SyncService], exports: [SyncService] })
export class SyncModule {}
