import { MailModule } from '../mail/mail.module.js'
import { NotificationChannelsController } from './notification-channels.controller.js'
import { NotificationChannelsService } from './notification-channels.service.js'
import { PrometheusAlertsController } from './prometheus-alerts.controller.js'
import { PrometheusAlertsService } from './prometheus-alerts.service.js'
import { PrometheusController } from './prometheus.controller.js'
import { MetricsExportController } from './metrics-export.controller.js'
import { Module } from '@nestjs/common'
import { CacheModule } from '../cache/cache.module.js'
import { WorkloadLogCache } from './workload-log-cache.js'
import { DatabaseModule } from '../database/database.module.js'
import { RateLimitModule } from '../rate-limit/rate-limit.module.js'
import { EnergyModule } from './energy/energy.module.js'
import { MonitorController } from './monitor.controller.js'
import { MonitorService } from './monitor.service.js'
import { RetentionService } from './retention.service.js'

@Module({
    imports: [DatabaseModule, RateLimitModule, CacheModule, MailModule, EnergyModule],
    controllers: [
        MonitorController,
        MetricsExportController,
        PrometheusController,
        PrometheusAlertsController,
        NotificationChannelsController,
    ],
    providers: [
        MonitorService,
        RetentionService,
        WorkloadLogCache,
        PrometheusAlertsService,
        NotificationChannelsService,
    ],
})
export class MonitorModule {}
