import { Module } from '@nestjs/common'
import { DatabaseModule } from '../database/database.module.js'
import { RateLimitModule } from '../rate-limit/rate-limit.module.js'
import { MonitorController } from './monitor.controller.js'
import { MonitorService } from './monitor.service.js'
import { RetentionService } from './retention.service.js'

@Module({
    imports: [DatabaseModule, RateLimitModule],
    controllers: [MonitorController],
    providers: [MonitorService, RetentionService],
})
export class MonitorModule {}
