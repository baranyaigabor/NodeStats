import { Module } from '@nestjs/common'
import { CacheModule } from '../../cache/cache.module.js'
import { DatabaseModule } from '../../database/database.module.js'
import { WorkloadLogCache } from '../workload-log-cache.js'
import { AgentReports } from './agent-reports.js'
import { CommandDispatcher } from './command-dispatcher.js'
import { CommandOutputRegistry } from './command-output.js'
import { CommandService } from './command-service.js'
import { CommandStore } from './command-store.js'
import { ConnectionRegistry } from './connection-registry.js'
import { ControlController } from './control.controller.js'
import { ControlGateway } from './control-gateway.js'
import { ControlMaintenance } from './control-maintenance.js'
import { HttpExchange } from './http-exchange.js'
import { LogStreamHub } from './log-stream-hub.js'
import { NodeControlStore } from './node-control-store.js'

/** The persistent control channel: agent gateway, command store, dispatcher and the account facing API. */
@Module({
    imports: [DatabaseModule, CacheModule],
    controllers: [ControlController],
    providers: [
        CommandStore,
        NodeControlStore,
        ConnectionRegistry,
        CommandDispatcher,
        HttpExchange,
        WorkloadLogCache,
        CommandOutputRegistry,
        CommandService,
        AgentReports,
        ControlMaintenance,
        LogStreamHub,
        ControlGateway,
    ],
    exports: [CommandService, CommandOutputRegistry, NodeControlStore, ConnectionRegistry, LogStreamHub],
})
export class ControlModule {}
