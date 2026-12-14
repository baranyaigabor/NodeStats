import { MailModule } from '../mail/mail.module.js'
import { AlertDispatcher } from './alerts/alert-dispatcher.js'
import { AlertEngine } from './alerts/alert-engine.js'
import { AlertEvaluator } from './alerts/alert-evaluator.js'
import { AlertMutesService } from './alerts/alert-mutes.service.js'
import { AlertOverviewService } from './alerts/alert-overview.service.js'
import { AlertSettingsService } from './alerts/alert-settings.service.js'
import { AlertsController } from './alerts/alerts.controller.js'
import { NotificationChannelsController } from './notification-channels.controller.js'
import { NotificationChannelsService } from './notification-channels.service.js'
import { PrometheusAlertsController } from './prometheus-alerts.controller.js'
import { PrometheusAlertsService } from './prometheus-alerts.service.js'
import { PrometheusController } from './prometheus.controller.js'
import { MetricsExportController } from './metrics-export.controller.js'
import { Module } from '@nestjs/common'
import { CacheModule } from '../cache/cache.module.js'
import { ControlModule } from './control/control.module.js'
import { SectionsModule } from './sections/sections.module.js'
import { DatabaseModule } from '../database/database.module.js'
import { RateLimitModule } from '../rate-limit/rate-limit.module.js'
import { AuditModule } from './audit-events/audit.module.js'
import { DriftModule } from './drift/drift.module.js'
import { EnergyModule } from './energy/energy.module.js'
import { MonitorController } from './monitor.controller.js'
import { MonitorService } from './monitor.service.js'
import { RetentionService } from './retention.service.js'
import { ServiceMapModule } from './service-map/service-map.module.js'
import { UptimeModule } from './uptime/uptime.module.js'

@Module({
    imports: [
        DatabaseModule,
        RateLimitModule,
        CacheModule,
        MailModule,
        ControlModule,
        SectionsModule,
        EnergyModule,
        DriftModule,
        AuditModule,
        UptimeModule,
        ServiceMapModule,
    ],
    controllers: [
        MonitorController,
        MetricsExportController,
        PrometheusController,
        PrometheusAlertsController,
        NotificationChannelsController,
        AlertsController,
    ],
    providers: [
        MonitorService,
        RetentionService,
        PrometheusAlertsService,
        NotificationChannelsService,
        AlertEngine,
        AlertEvaluator,
        AlertDispatcher,
        AlertMutesService,
        AlertOverviewService,
        AlertSettingsService,
    ],
})
export class MonitorModule {}
