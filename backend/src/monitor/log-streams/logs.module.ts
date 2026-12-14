import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { ControlModule } from '../control/control.module.js'
import { LOG_STREAM_POLICY, logStreamPolicyFromEnvironment } from './log-stream-policy.js'
import { LogStreamManager } from './log-stream-manager.js'
import { LogsController } from './logs.controller.js'

/** Read only log streams of workloads: the manager, its limits and the browser endpoint. */
@Module({
    imports: [DatabaseModule, ControlModule],
    controllers: [LogsController],
    providers: [
        { provide: LOG_STREAM_POLICY, useFactory: () => logStreamPolicyFromEnvironment(process.env) },
        LogStreamManager,
    ],
    exports: [LogStreamManager],
})
export class LogsModule {}
