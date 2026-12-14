import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { ControlModule } from '../control/control.module.js'
import { CleanupController } from './cleanup.controller.js'
import { CleanupInventorySink } from './cleanup-section-sink.js'
import { CleanupService } from './cleanup.service.js'
import { CleanupSettlement } from './cleanup-settlement.js'
import { CleanupStore } from './cleanup-store.js'

/** The cleanup wizard: inventory of the agent, dry run, approval, per-item results and retry. */
@Module({
    imports: [DatabaseModule, ControlModule],
    controllers: [CleanupController],
    providers: [CleanupStore, CleanupSettlement, CleanupService, CleanupInventorySink],
})
export class CleanupModule {}
