import { AgentReports } from '../../dist/monitor/control/agent-reports.js'
import { CommandDispatcher } from '../../dist/monitor/control/command-dispatcher.js'
import { CommandOutputRegistry } from '../../dist/monitor/control/command-output.js'
import { CommandService } from '../../dist/monitor/control/command-service.js'
import { CommandStore } from '../../dist/monitor/control/command-store.js'
import { ConnectionRegistry } from '../../dist/monitor/control/connection-registry.js'
import { ControlGateway } from '../../dist/monitor/control/control-gateway.js'
import { ControlMaintenance } from '../../dist/monitor/control/control-maintenance.js'
import { HttpExchange } from '../../dist/monitor/control/http-exchange.js'
import { NodeControlStore } from '../../dist/monitor/control/node-control-store.js'
import { CapabilitiesSink } from '../../dist/monitor/sections/capabilities-sink.js'
import { ProcessSampleSink } from '../../dist/monitor/sections/process-sample-sink.js'
import { ProcessSampleStore } from '../../dist/monitor/sections/process-sample-store.js'
import { SampleSectionRegistry } from '../../dist/monitor/sections/section-sink.js'

/**
 * Wires the control channel services by hand, the way the Nest module does, on top of one database pool.
 * Timers stay off: tests call `dispatcher.sweep()` and `maintenance.run()` when they need them.
 *
 * @param {import('pg').Pool} pool The database pool.
 * @returns {object} The services, keyed by role.
 */
export function createControlStack(pool) {
    const database = { pool }
    const store = new CommandStore(database)
    const nodes = new NodeControlStore(database)
    const registry = new ConnectionRegistry()
    const dispatcher = new CommandDispatcher(store, nodes, registry)
    const exchange = new HttpExchange(store)
    const commands = new CommandService(store, nodes, dispatcher, exchange)
    const outputs = new CommandOutputRegistry()
    const reports = new AgentReports(store, nodes, dispatcher, undefined, outputs)
    const maintenance = new ControlMaintenance(registry, nodes)
    const adapterHost = { httpAdapter: { getHttpServer: () => undefined } }
    const gateway = new ControlGateway(adapterHost, nodes, registry, reports, dispatcher)
    const processSamples = new ProcessSampleStore(database)
    const sections = new SampleSectionRegistry()
    sections.register(new CapabilitiesSink(nodes))
    sections.register(new ProcessSampleSink(processSamples))
    return {
        database,
        store,
        nodes,
        registry,
        dispatcher,
        exchange,
        commands,
        reports,
        outputs,
        maintenance,
        gateway,
        sections,
        processSamples,
    }
}
