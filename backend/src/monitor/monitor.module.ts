import { MailModule } from '../mail/mail.module.js'
import { AlertDispatcher } from './alerts/alert-dispatcher.js'
import { AlertEngine } from './alerts/alert-engine.js'
import { AlertEvaluator } from './alerts/alert-evaluator.js'
import { AlertMutesService } from './alerts/alert-mutes.service.js'
import { AlertOverviewService } from './alerts/alert-overview.service.js'
import { AlertSettingsService } from './alerts/alert-settings.service.js'
import { AlertsController } from './alerts/alerts.controller.js'
import { EvidenceCollectorService } from './alerts/evidence/evidence-collector.service.js'
import { AnomalyController } from './anomaly/anomaly.controller.js'
import { AnomalyRulesService } from './anomaly/anomaly-rules.service.js'
import { AnomalyService } from './anomaly/anomaly.service.js'
import { MemoryAnalysis } from './anomaly/memory-analysis.js'
import { MemoryGrowthDetector } from './anomaly/memory-growth-detector.js'
import { MemoryHistory } from './anomaly/memory-history.js'
import { MemorySeriesStore } from './anomaly/memory-series.store.js'
import { BenchmarkModule } from './benchmark/benchmark.module.js'
import { CleanupModule } from './cleanup/cleanup.module.js'
import { NotificationChannelsController } from './notification-channels.controller.js'
import { NotificationChannelsService } from './notification-channels.service.js'
import { PrometheusAlertsController } from './prometheus-alerts.controller.js'
import { PrometheusAlertsService } from './prometheus-alerts.service.js'
import { PrometheusController } from './prometheus.controller.js'
import { MetricsExportController } from './metrics-export.controller.js'
import { Module } from '@nestjs/common'
import { CacheModule } from '../cache/cache.module.js'
import { ControlModule } from './control/control.module.js'
import { LogsModule } from './log-streams/logs.module.js'
import { EnrollmentController } from './enrollment/enrollment.controller.js'
import { EnrollmentService } from './enrollment/enrollment.service.js'
import { SectionsModule } from './sections/sections.module.js'
import { UpdateJobModule } from './update-job/update-job.module.js'
import { DatabaseModule } from '../database/database.module.js'
import { RateLimitModule } from '../rate-limit/rate-limit.module.js'
import { AuditModule } from './audit-events/audit.module.js'
import { DriftModule } from './drift/drift.module.js'
import { EnergyModule } from './energy/energy.module.js'
import { ProcessesModule } from './processes/processes.module.js'
import { MonitorController } from './monitor.controller.js'
import { MonitorService } from './monitor.service.js'
import { RetentionService } from './retention.service.js'
import { ServiceMapModule } from './service-map/service-map.module.js'
import { UptimeModule } from './uptime/uptime.module.js'
import { SummaryFeedController } from './summary-feed/summary-feed.controller.js'
import { SummaryFeedHub } from './summary-feed/summary-feed-hub.js'
import { SummaryFeedService } from './summary-feed/summary-feed.service.js'
import { SummaryFeedSource } from './summary-feed/summary-feed-source.js'

@Module({
    imports: [
        DatabaseModule,
        RateLimitModule,
        CacheModule,
        MailModule,
        ControlModule,
        SectionsModule,
        LogsModule,
        EnergyModule,
        BenchmarkModule,
        CleanupModule,
        UpdateJobModule,
        DriftModule,
        ProcessesModule,
        AuditModule,
        UptimeModule,
        ServiceMapModule,
    ],
    controllers: [
        MonitorController,
        EnrollmentController,
        MetricsExportController,
        PrometheusController,
        PrometheusAlertsController,
        NotificationChannelsController,
        AlertsController,
        SummaryFeedController,
        AnomalyController,
    ],
    providers: [
        MonitorService,
        EnrollmentService,
        RetentionService,
        PrometheusAlertsService,
        NotificationChannelsService,
        AlertEngine,
        EvidenceCollectorService,
        AlertEvaluator,
        AlertDispatcher,
        AlertMutesService,
        AlertOverviewService,
        AlertSettingsService,
        SummaryFeedSource,
        SummaryFeedHub,
        SummaryFeedService,
        MemorySeriesStore,
        MemoryHistory,
        MemoryAnalysis,
        AnomalyRulesService,
        AnomalyService,
        MemoryGrowthDetector,
    ],
})
export class MonitorModule {}
