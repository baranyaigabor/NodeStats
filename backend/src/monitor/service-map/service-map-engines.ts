import type { ServiceMapEngine, ServiceMapNode, ServiceMapState } from '@fullstack-starter/shared'

type EngineStatus = NonNullable<ServiceMapEngine['status']>

const STATE_PRECEDENCE: readonly EngineStatus[] = ['denied', 'unknown', 'stale', 'unsupported']

/**
 * Reads the access status of an engine. An engine entry without status comes from an agent that sends no metadata and
 * counts as readable, like a section without status.
 * @param engine Engine entry of the delivery.
 */
export function engineStatus(engine: ServiceMapEngine): EngineStatus {
    return engine.status ?? 'ok'
}

/**
 * Whether the entry describes the engine of a node. An entry without cluster covers every cluster of its engine.
 * @param engine Engine entry of the delivery.
 * @param node Node of the graph.
 */
export function engineCovers(engine: ServiceMapEngine, node: ServiceMapNode): boolean {
    if (engine.engine !== node.engine) return false
    return engine.cluster === undefined || engine.cluster === node.cluster
}

/**
 * Whether the delivery proves the nodes of an engine. A node is unreadable when any entry that covers it is not `ok`.
 * @param node Node of the graph.
 * @param engines Engine entries of the delivery.
 */
export function isNodeReadable(node: ServiceMapNode, engines: readonly ServiceMapEngine[]): boolean {
    return engines.every((engine) => !engineCovers(engine, node) || engineStatus(engine) === 'ok')
}

/**
 * Whether the delivery proves at least one engine. A delivery without engine entries has no per engine access state.
 * @param engines Engine entries of the delivery.
 */
export function hasReadableEngine(engines: readonly ServiceMapEngine[]): boolean {
    return engines.length === 0 || engines.some((engine) => engineStatus(engine) === 'ok')
}

/**
 * Whether some engine of the delivery is not readable.
 * @param engines Engine entries of the delivery.
 */
export function hasUnreadableEngine(engines: readonly ServiceMapEngine[]): boolean {
    return engines.some((engine) => engineStatus(engine) !== 'ok')
}

/**
 * The access state a set of engines adds up to. Readable engines give `ok`. When no engine is readable the most
 * serious problem wins, so a denied engine is never reported as merely stale.
 * @param engines Engine entries of the delivery.
 */
export function stateOfEngines(engines: readonly ServiceMapEngine[]): ServiceMapState {
    if (hasReadableEngine(engines)) return 'ok'
    const statuses = new Set(engines.map(engineStatus))
    return STATE_PRECEDENCE.find((status) => statuses.has(status)) ?? 'unknown'
}

/**
 * Names an engine entry for the response.
 * @param engine Engine entry of the delivery.
 */
export function engineLabel(engine: ServiceMapEngine): string {
    return engine.cluster === undefined ? engine.engine : `${engine.engine}/${engine.cluster}`
}
