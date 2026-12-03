// Phase 5.4 report endpoints (plan §9.1). Thin: every rule — authorization, scope, filters, periods and metrics — lives
// in the reporting services. WP-2: summary. WP-3: classes. WP-4: learners and one learner. WP-5: teachers. WP-6: export.
import { Controller, Get, Param, Query, StreamableFile } from '@nestjs/common'
import { ApiBearerAuth, ApiProduces, ApiTags } from '@nestjs/swagger'
import { Readable } from 'node:stream'
import { Me, type CurrentUser } from '../common/auth'
import { ClassReportQueryDto, ExportQueryDto, LearnerReportQueryDto, PeriodQueryDto, ReportFiltersDto, TeacherReportQueryDto } from './reports.dto'
import { ReportsService, type OrganizationSummary } from './reports.service'
import { ReportViewsService, type ClassReport, type LearnerDetail, type LearnerReport, type TeacherReport } from './reports.views'
import { ReportExportService } from './reports.export'

@ApiTags('reports')
@ApiBearerAuth()
@Controller('organizations/:organizationId/reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService, private readonly views: ReportViewsService, private readonly exports: ReportExportService) {}

  /** Admins: the organization; teachers: their own classes; platform oversight: aggregate (no identifiers). */
  @Get('summary')
  summary(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: ReportFiltersDto): Promise<OrganizationSummary> {
    return this.reports.summary(me, organizationId, q)
  }

  /** Class comparison rows (counts and rates; no learner fields), ordered by class name. Paged. */
  @Get('classes')
  classes(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: ClassReportQueryDto): Promise<ClassReport> {
    return this.views.classes(me, organizationId, q)
  }

  /** Learner rows with classification. Admins and teachers (own classes); platform oversight 403. Paged. */
  @Get('learners')
  learners(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: LearnerReportQueryDto): Promise<LearnerReport> {
    return this.views.learners(me, organizationId, q)
  }

  /** One learner in the caller's scope (404 otherwise). */
  @Get('learners/:userId')
  learner(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Param('userId') userId: string, @Query() q: PeriodQueryDto): Promise<LearnerDetail> {
    return this.views.learner(me, organizationId, userId, q)
  }

  /** Admins: per-teacher rows and totals. Platform oversight: the three totals only. Teachers 403. */
  @Get('teachers')
  teachers(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: TeacherReportQueryDto): Promise<TeacherReport> {
    return this.views.teachers(me, organizationId, q)
  }

  /** One report as CSV (UTF-8 with BOM), within the caller's scope: the same rows as the JSON report. */
  @Get('export')
  @ApiProduces('text/csv')
  async export(@Me() me: CurrentUser, @Param('organizationId') organizationId: string, @Query() q: ExportQueryDto): Promise<StreamableFile> {
    const file = await this.exports.export(me, organizationId, q)
    return new StreamableFile(Readable.from(file.body), { type: 'text/csv; charset=utf-8', disposition: `attachment; filename="${file.filename}"` })
  }
}
