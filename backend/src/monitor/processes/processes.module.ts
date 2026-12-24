import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { ProcessHistoryController } from './process-history.controller.js'
import { ProcessHistoryService } from './process-history.service.js'
import { ProcessHistoryStore } from './process-history.store.js'
import { ProcessRuleWorker } from './process-rule-worker.service.js'
import { ProcessRulesController } from './process-rules.controller.js'
import { ProcessRulesService } from './process-rules.service.js'
import { ProcessRulesStore } from './process-rules.store.js'
import { ProcessSampleSink } from './process-sample-sink.js'

/** Stored per-minute process history and process alert rules. */
@Module({
    imports: [DatabaseModule],
    controllers: [ProcessHistoryController, ProcessRulesController],
    providers: [
        AlertEngine,
        ProcessHistoryStore,
        ProcessHistoryService,
        ProcessSampleSink,
        ProcessRulesStore,
        ProcessRulesService,
        ProcessRuleWorker,
    ],
    exports: [ProcessHistoryStore, ProcessRulesStore],
})
export class ProcessesModule {}
