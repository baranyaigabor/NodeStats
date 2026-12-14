import {
    sectionIsCurrent,
    type ServiceMapEngine,
    type ServiceMapGraph,
    type ServiceMapSection,
    type ServiceMapState,
} from '@fullstack-starter/shared'
import { buildGraph, topologyHash, withoutTraffic } from './service-map-build.js'
import { hasReadableEngine, hasUnreadableEngine, stateOfEngines } from './service-map-engines.js'

/** The latest service map of a node as the database keeps it. */
export type StoredServiceMap = {
    state: ServiceMapState
    partial: boolean
    graph: ServiceMapGraph | null
    graphHash: string | null
    snapshotId: number | null
    engines: ServiceMapEngine[]
    collectedAt: Date | null
    receivedAt: Date
}

/** A new graph that replaces the stored one. */
export type GraphReplacement = { graph: ServiceMapGraph; hash: string; collectedAt: Date | null }

/** What one delivery changes. Without a replacement the stored graph stays as it is. */
export type DeliveryPlan = {
    state: ServiceMapState
    partial: boolean
    engines: ServiceMapEngine[]
    replacement: GraphReplacement | null
}

function reportedCollectionTime(section: ServiceMapSection, receivedAt: Date): Date | null {
    if (section.collectedAt === undefined) return null
    const collectedAt = new Date(section.collectedAt)
    return collectedAt.getTime() > receivedAt.getTime() ? receivedAt : collectedAt
}

function deliveryState(section: ServiceMapSection, engines: readonly ServiceMapEngine[]): ServiceMapState {
    if (sectionIsCurrent(section)) return stateOfEngines(engines)
    return section.status ?? 'unknown'
}

/**
 * Decides what a delivery changes. The graph is only replaced by a delivery that is current, carries a node list and
 * has at least one readable engine. Every other delivery, a denied or stale one, one without nodes, or one where no
 * engine could be read, only updates the access state and the engines. It is never read as an empty map.
 * @param previous What is stored for the node, or null for the first delivery.
 * @param section Validated section of the delivery.
 * @param receivedAt Server receive time.
 * @param trafficAllowed False when the policy of the node switched the `trafficSummary` capability off: the graph is
 * then kept without observed edges, external nodes and traffic summary, whatever the delivery carries.
 */
export function planDelivery(
    previous: StoredServiceMap | null,
    section: ServiceMapSection,
    receivedAt: Date,
    trafficAllowed = true,
): DeliveryPlan {
    const replaces =
        sectionIsCurrent(section) && section.nodes !== undefined && hasReadableEngine(section.engines ?? [])
    const engines = section.engines ?? (replaces ? [] : (previous?.engines ?? []))
    const state = deliveryState(section, engines)
    if (!replaces) return { state, partial: previous?.partial ?? false, engines, replacement: null }
    const built = buildGraph(section, engines, previous?.graph ?? null)
    const graph = trafficAllowed ? built.graph : withoutTraffic(built.graph)
    return {
        state,
        partial:
            built.partial || section.partial === true || section.complete === false || hasUnreadableEngine(engines),
        engines,
        replacement: {
            graph,
            hash: topologyHash(graph),
            collectedAt: reportedCollectionTime(section, receivedAt),
        },
    }
}
