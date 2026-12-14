import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { UptimeController } from './uptime.controller.js'
import { UptimeReadService } from './uptime-read.service.js'
import { UptimeRuleWorker } from './uptime-rule-worker.service.js'
import { UptimeRulesService } from './uptime-rules.service.js'
import { UptimeChecksSink } from './uptime-sink.js'
import { UptimeStore } from './uptime-store.js'

/** Uptime and TLS checks: the sink of the `uptimeChecks` section, the read API and the alert rule templates. */
@Module({
    imports: [DatabaseModule],
    controllers: [UptimeController],
    providers: [AlertEngine, UptimeStore, UptimeChecksSink, UptimeReadService, UptimeRulesService, UptimeRuleWorker],
})
export class UptimeModule {}
