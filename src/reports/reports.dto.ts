// Validated report filters (Phase 5.4 WP-1; plan §9). Shared by the later report endpoints (WP-2 to WP-6); WP-1 adds
// no endpoint. Unknown fields are refused by the global ValidationPipe (forbidNonWhitelisted).
import { ApiPropertyOptional } from '@nestjs/swagger'
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator'

const DAY = /^\d{4}-\d{2}-\d{2}$/

export class ReportFiltersDto {
  @ApiPropertyOptional({ description: 'First local day of the period (YYYY-MM-DD, organization time zone)' }) @IsString() @Matches(DAY) from!: string
  @ApiPropertyOptional({ description: 'Last local day of the period, inclusive (at most 366 days)' }) @IsString() @Matches(DAY) to!: string
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(4, 80) classId?: string
  @ApiPropertyOptional({ description: 'Organization admins only' }) @IsOptional() @IsString() @Length(4, 80) teacherId?: string
  @ApiPropertyOptional({ enum: ['include', 'exclude'], description: 'Archived classes (default: include, D5.4-8)' }) @IsOptional() @IsIn(['include', 'exclude']) archived?: 'include' | 'exclude'
}

export type ScopeFilters = Pick<ReportFiltersDto, 'classId' | 'teacherId' | 'archived'>

// ── WP-3 to WP-6 (plan §9.1): additive query DTOs built on the WP-1 filters ─────────────────────────────────────────

const CURSOR = { description: 'Opaque page cursor from the previous answer (bound to the caller and the filters)' }
const LIMIT = { description: 'Rows per page (default 50, at most 200)' }

/** `GET …/reports/classes`: the summary filters plus class status and paging. */
export class ClassReportQueryDto extends ReportFiltersDto {
  @ApiPropertyOptional({ enum: ['active', 'archived', 'all'], description: 'Class status (default: all)' }) @IsOptional() @IsIn(['active', 'archived', 'all']) status?: 'active' | 'archived' | 'all'
  @ApiPropertyOptional(CURSOR) @IsOptional() @IsString() @Length(1, 600) cursor?: string
  @ApiPropertyOptional(LIMIT) @IsOptional() @IsString() @Matches(/^\d{1,3}$/) limit?: string
}

/** `GET …/reports/learners`: the summary filters plus classification and paging. */
export class LearnerReportQueryDto extends ReportFiltersDto {
  @ApiPropertyOptional({ enum: ['current', 'staff', 'former', 'all'], description: 'Classification (default: all; "all" includes unclassified enrollments)' }) @IsOptional() @IsIn(['current', 'staff', 'former', 'all']) status?: 'current' | 'staff' | 'former' | 'all'
  @ApiPropertyOptional(CURSOR) @IsOptional() @IsString() @Length(1, 600) cursor?: string
  @ApiPropertyOptional(LIMIT) @IsOptional() @IsString() @Matches(/^\d{1,3}$/) limit?: string
}

/** `GET …/reports/learners/:userId` and the period-only reports: `from` and `to`. */
export class PeriodQueryDto {
  @ApiPropertyOptional({ description: 'First local day of the period (YYYY-MM-DD, organization time zone)' }) @IsString() @Matches(DAY) from!: string
  @ApiPropertyOptional({ description: 'Last local day of the period, inclusive (at most 366 days)' }) @IsString() @Matches(DAY) to!: string
}

/** `GET …/reports/teachers`: period and paging only (plan §9.1). */
export class TeacherReportQueryDto extends PeriodQueryDto {
  @ApiPropertyOptional(CURSOR) @IsOptional() @IsString() @Length(1, 600) cursor?: string
  @ApiPropertyOptional(LIMIT) @IsOptional() @IsString() @Matches(/^\d{1,3}$/) limit?: string
}

export const REPORT_TYPES = ['summary', 'classes', 'learners', 'teachers'] as const
export type ReportType = (typeof REPORT_TYPES)[number]

/**
 * `GET …/reports/export`: one report as CSV, with that report's filters. `status` is checked against the report type
 * by the service (classes: active|archived|all; learners: current|staff|former|all); the teachers report takes no
 * class, teacher, archived or status filter (400). Paging is internal: the export contains every authorized row.
 */
export class ExportQueryDto extends ReportFiltersDto {
  @ApiPropertyOptional({ enum: REPORT_TYPES }) @IsIn(REPORT_TYPES as unknown as string[]) reportType!: ReportType
  @ApiPropertyOptional({ description: 'classes: active|archived|all; learners: current|staff|former|all' }) @IsOptional() @IsIn(['active', 'archived', 'all', 'current', 'staff', 'former']) status?: string
}
