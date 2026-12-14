import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { AuditController } from './audit.controller.js'
import { AuditReadService } from './audit-read.service.js'
import { AuditRuleWorker } from './audit-rule-worker.service.js'
import { AuditRulesService } from './audit-rules.service.js'
import { AuthEventsSink } from './audit-sink.js'
import { AuditStore } from './audit-store.js'

/** The audit events: the sink of the `authEvents` section, its store, the read API and the burst alert rules. */
@Module({
    imports: [DatabaseModule],
    controllers: [AuditController],
    providers: [AlertEngine, AuditStore, AuditReadService, AuthEventsSink, AuditRulesService, AuditRuleWorker],
})
export class AuditModule {}
