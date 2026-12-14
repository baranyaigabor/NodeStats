import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { AuditController } from './audit.controller.js'
import { AuditReadService } from './audit-read.service.js'
import { AuthEventsSink } from './audit-sink.js'
import { AuditStore } from './audit-store.js'

/** The audit events: the sink of the `authEvents` section, its store and the read API. */
@Module({
    imports: [DatabaseModule],
    controllers: [AuditController],
    providers: [AuditStore, AuditReadService, AuthEventsSink],
})
export class AuditModule {}
