import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { ProcessHistoryController } from './process-history.controller.js'
import { ProcessHistoryService } from './process-history.service.js'
import { ProcessHistoryStore } from './process-history.store.js'
import { ProcessSampleSink } from './process-sample-sink.js'

/** Stored per-minute process history: section sink, retention helper, and read API. */
@Module({
    imports: [DatabaseModule],
    controllers: [ProcessHistoryController],
    providers: [ProcessHistoryStore, ProcessHistoryService, ProcessSampleSink],
    exports: [ProcessHistoryStore],
})
export class ProcessesModule {}
