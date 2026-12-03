// School-wide reporting (Phase 5.4). WP-1: the reporting core (ReportsService). WP-2 to WP-6: the report endpoints
// (ReportsController) — summary (WP-2), classes (WP-3), learners (WP-4), teachers (WP-5) and CSV export (WP-6), built
// on the core by ReportViewsService and ReportExportService.
import { Module } from '@nestjs/common'
import { ReportsController } from './reports.controller'
import { ReportExportService } from './reports.export'
import { ReportsService } from './reports.service'
import { ReportViewsService } from './reports.views'

@Module({ controllers: [ReportsController], providers: [ReportsService, ReportViewsService, ReportExportService], exports: [ReportsService] })
export class ReportsModule {}
