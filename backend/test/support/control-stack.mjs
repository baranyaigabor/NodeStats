import { AgentReports } from '../../dist/monitor/control/agent-reports.js'
import { CommandDispatcher } from '../../dist/monitor/control/command-dispatcher.js'
import { CommandService } from '../../dist/monitor/control/command-service.js'
import { CommandStore } from '../../dist/monitor/control/command-store.js'
import { ConnectionRegistry } from '../../dist/monitor/control/connection-registry.js'
import { ControlGateway } from '../../dist/monitor/control/control-gateway.js'
import { ControlMaintenance } from '../../dist/monitor/control/control-maintenance.js'
import { HttpExchange } from '../../dist/monitor/control/http-exchange.js'
import { NodeControlStore } from '../../dist/monitor/control/node-control-store.js'
import { CapabilitiesSink } from '../../dist/monitor/sections/capabilities-sink.js'
import { SectionDrops } from '../../dist/monitor/sections/section-drops.js'
import { sectionPolicyFromEnvironment } from '../../dist/monitor/sections/section-policy.js'
import { SectionReader } from '../../dist/monitor/sections/section-reader.js'
import { SampleSectionRegistry } from '../../dist/monitor/sections/section-sink.js'
import { SectionStore } from '../../dist/monitor/sections/section-store.js'

/**
 * Wires the control channel services by hand, the way the Nest module does, on top of one database pool.
 * Timers stay off: tests call `dispatcher.sweep()` and `maintenance.run()` when they need them.
 *
 * @param {import('pg').Pool} pool The database pool.
 * @param {{ sectionPolicy?: object }} [options] Replaces the default section limits.
 * @returns {object} The services, keyed by role.
 */
export function createControlStack(pool, options = {}) {
    const database = { pool }
    const store = new CommandStore(database)
    const nodes = new NodeControlStore(database)
    const registry = new ConnectionRegistry()
    const dispatcher = new CommandDispatcher(store, nodes, registry)
    const exchange = new HttpExchange(store)
    const commands = new CommandService(store, nodes, dispatcher, exchange)
    const reports = new AgentReports(store, nodes, dispatcher)
    const maintenance = new ControlMaintenance(registry, nodes)
    const adapterHost = { httpAdapter: { getHttpServer: () => undefined } }
    const gateway = new ControlGateway(adapterHost, nodes, registry, reports, dispatcher)
    const sectionPolicy = options.sectionPolicy ?? sectionPolicyFromEnvironment({})
    const sectionStore = new SectionStore(database, sectionPolicy)
    const sectionDrops = new SectionDrops()
    const sections = new SampleSectionRegistry(sectionStore, sectionDrops)
    sections.register(new CapabilitiesSink(nodes))
    const sectionReader = new SectionReader(sectionStore, sections)
    return {
        database,
        store,
        nodes,
        registry,
        dispatcher,
        exchange,
        commands,
        reports,
        maintenance,
        gateway,
        sections,
        sectionStore,
        sectionDrops,
        sectionReader,
        sectionPolicy,
    }
}
