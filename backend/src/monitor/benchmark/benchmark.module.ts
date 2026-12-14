import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { ControlModule } from '../control/control.module.js'
import { BenchmarkController } from './benchmark.controller.js'
import { BenchmarkSectionSink } from './benchmark-section-sink.js'
import { BenchmarkService } from './benchmark.service.js'
import { BenchmarkSettlement } from './benchmark-settlement.js'
import { BenchmarkStore } from './benchmark-store.js'

/** The remote benchmark: run history per node, dispatch through the control channel and comparison. */
@Module({
    imports: [DatabaseModule, ControlModule],
    controllers: [BenchmarkController],
    providers: [BenchmarkStore, BenchmarkSettlement, BenchmarkService, BenchmarkSectionSink],
})
export class BenchmarkModule {}
