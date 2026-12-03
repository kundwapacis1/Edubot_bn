// Phase 5.5 — the organization audit viewer routes (plan revision 4, §6). GET only; organization admins only. Every rule
// (authorization, isolation, allow-list, platform-staff labels, export semantics) lives in AuditViewerService.
import { Controller, Get, Headers, Module, Param, Query, StreamableFile } from '@nestjs/common'
import { ApiBearerAuth, ApiHeader, ApiProduces, ApiPropertyOptional, ApiTags } from '@nestjs/swagger'
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator'
import { Me, type CurrentUser } from '../common/auth'
import { ALLOWED_ACTIONS, CATEGORIES, type AllowedAction, type Category } from './audit-viewer.catalogue'
import { AuditViewerService, type AuditDetail, type AuditList } from './audit-viewer.service'

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The viewer and export filters (§5.3). Unknown fields are refused by the global pipe (400). */
export class AuditExportQueryDto {
  @ApiPropertyOptional({ description: 'First local day (YYYY-MM-DD, organization time zone). Default: the last 30 days' }) @IsOptional() @IsString() @Matches(DAY) from?: string
  @ApiPropertyOptional({ description: 'Last local day, inclusive (at most 366 days)' }) @IsOptional() @IsString() @Matches(DAY) to?: string
  @ApiPropertyOptional({ enum: CATEGORIES }) @IsOptional() @IsIn(CATEGORIES as unknown as string[]) category?: Category
  @ApiPropertyOptional({ enum: ALLOWED_ACTIONS, description: 'An allow-listed action only' }) @IsOptional() @IsIn(ALLOWED_ACTIONS as unknown as string[]) action?: AllowedAction
  @ApiPropertyOptional({ description: 'A user id: events by that actor' }) @IsOptional() @IsString() @Length(4, 80) actorId?: string
  @ApiPropertyOptional({ description: 'A user or class id: events about it' }) @IsOptional() @IsString() @Length(4, 80) subjectId?: string
}

export class AuditListQueryDto extends AuditExportQueryDto {
  @ApiPropertyOptional({ description: 'Opaque page cursor (bound to the caller, the organization and the filters)' }) @IsOptional() @IsString() @Length(1, 600) cursor?: string
  @ApiPropertyOptional({ description: 'Rows per page (default 50, at most 200)' }) @IsOptional() @IsString() @Matches(/^\d{1,3}$/) limit?: string
}

@ApiTags('audit')
@ApiBearerAuth()
@Controller('organizations/:organizationId/audit')
export class AuditViewerController {
  constructor(private readonly viewer: AuditViewerService) {}

  @Get()
  list(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: AuditListQueryDto): Promise<AuditList> {
    return this.viewer.list(me, organizationId, q)
  }

  /** Declared before `:eventId`, so "export" is never taken as an event id. */
  @Get('export')
  @ApiProduces('text/csv')
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'One key per export action; a retry with the same key and filters returns the same export without a second audit event' })
  async export(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: AuditExportQueryDto, @Headers('idempotency-key') key?: string): Promise<StreamableFile> {
    const file = await this.viewer.export(me, organizationId, q, key)
    return new StreamableFile(file.body, { type: 'text/csv; charset=utf-8', disposition: `attachment; filename="${file.filename}"`, length: file.body.length })
  }

  @Get(':eventId')
  detail(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Param('eventId') eventId: string): Promise<AuditDetail> {
    return this.viewer.detail(me, organizationId, eventId)
  }
}

@Module({ controllers: [AuditViewerController], providers: [AuditViewerService] })
export class AuditViewerModule {}
