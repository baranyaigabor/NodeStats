import { AgentReports } from '../../dist/monitor/control/agent-reports.js'
import { CommandDispatcher } from '../../dist/monitor/control/command-dispatcher.js'
import { CommandOutputRegistry } from '../../dist/monitor/control/command-output.js'
import { CommandService } from '../../dist/monitor/control/command-service.js'
import { CommandStore } from '../../dist/monitor/control/command-store.js'
import { ConnectionRegistry } from '../../dist/monitor/control/connection-registry.js'
import { ControlGateway } from '../../dist/monitor/control/control-gateway.js'
import { ControlMaintenance } from '../../dist/monitor/control/control-maintenance.js'
import { HttpExchange } from '../../dist/monitor/control/http-exchange.js'
import { LogStreamHub } from '../../dist/monitor/control/log-stream-hub.js'
import { NodeControlStore } from '../../dist/monitor/control/node-control-store.js'
import { LogStreamManager } from '../../dist/monitor/log-streams/log-stream-manager.js'
import { DEFAULT_LOG_STREAM_POLICY } from '../../dist/monitor/log-streams/log-stream-policy.js'
import { CapabilitiesSink } from '../../dist/monitor/sections/capabilities-sink.js'
import { OptInGate } from '../../dist/monitor/sections/opt-in-gate.js'
import { SectionDrops } from '../../dist/monitor/sections/section-drops.js'
import { sectionPolicyFromEnvironment } from '../../dist/monitor/sections/section-policy.js'
import { SectionReader } from '../../dist/monitor/sections/section-reader.js'
import { SampleSectionRegistry } from '../../dist/monitor/sections/section-sink.js'
import { SectionStore } from '../../dist/monitor/sections/section-store.js'

/** Log stream timings short enough for tests, with the limits of the production defaults. */
export const TEST_LOG_POLICY = {
    ...DEFAULT_LOG_STREAM_POLICY,
    tickMs: 20,
    mergeWindowMs: 40,
    revalidateMs: 150,
    resumeGraceMs: 600,
    keepAliveMs: 400,
    retryMs: 500,
}

/**
 * Wires the control channel services by hand, the way the Nest module does, on top of one database pool.
 * Timers stay off: tests call `dispatcher.sweep()` and `maintenance.run()` when they need them.
 *
 * @param {import('pg').Pool} pool The database pool.
 * @param {{ sectionPolicy?: object, logPolicy?: object }} [options] Replaces the default section and log stream limits.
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
    const outputs = new CommandOutputRegistry()
    const logHub = new LogStreamHub()
    const reports = new AgentReports(store, nodes, dispatcher, undefined, logHub, outputs)
    const maintenance = new ControlMaintenance(registry, nodes)
    const adapterHost = { httpAdapter: { getHttpServer: () => undefined } }
    const gateway = new ControlGateway(adapterHost, nodes, registry, reports, dispatcher, logHub)
    const sectionPolicy = options.sectionPolicy ?? sectionPolicyFromEnvironment({})
    const sectionStore = new SectionStore(database, sectionPolicy)
    const sectionDrops = new SectionDrops()
    const gate = new OptInGate(nodes, database)
    const sections = new SampleSectionRegistry(sectionStore, sectionDrops, gate)
    sections.register(new CapabilitiesSink(nodes, sections))
    const sectionReader = new SectionReader(sectionStore, sections, gate)
    const logPolicy = { ...TEST_LOG_POLICY, ...options.logPolicy }
    const logStreams = new LogStreamManager(database, nodes, registry, logHub, logPolicy)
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
        sectionStore,
        sectionDrops,
        sectionReader,
        sectionPolicy,
        logHub,
        logPolicy,
        logStreams,
    }
}
