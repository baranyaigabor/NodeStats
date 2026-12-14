import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { DriftController } from './drift.controller.js'
import { DriftReadService } from './drift-read.service.js'
import { DriftRecorder } from './drift-recorder.js'
import { InventorySink, WorkloadInventorySink } from './drift-sinks.js'

/** The drift log: the sinks of the inventory sections, the recorder and the read API. */
@Module({
    imports: [DatabaseModule],
    controllers: [DriftController],
    providers: [DriftRecorder, DriftReadService, InventorySink, WorkloadInventorySink],
})
export class DriftModule {}
