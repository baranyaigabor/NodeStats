import { MetricsExportController } from './metrics-export.controller.js'
import { Module } from '@nestjs/common'
import { CacheModule } from '../cache/cache.module.js'
import { WorkloadLogCache } from './workload-log-cache.js'
import { DatabaseModule } from '../database/database.module.js'
import { RateLimitModule } from '../rate-limit/rate-limit.module.js'
import { MonitorController } from './monitor.controller.js'
import { MonitorService } from './monitor.service.js'
import { RetentionService } from './retention.service.js'

@Module({
    imports: [DatabaseModule, RateLimitModule, CacheModule],
    controllers: [MonitorController, MetricsExportController],
    providers: [MonitorService, RetentionService, WorkloadLogCache],
})
export class MonitorModule {}
