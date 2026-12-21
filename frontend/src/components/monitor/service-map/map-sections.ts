/**
 * Tolerant reader of the `serviceMap` section an agent reports. The server assembles the canonical graph and keeps the
 * last known one, so the panel reads that first. When the server cannot be read, the live report of the agent is
 * shown instead, converted to the same shape, so the rest of the panel has one model to draw.
 * @module
 */
import {
    ServiceMapEdgeSchema,
    ServiceMapNodeSchema,
    ServiceMapSectionSchema,
    type NodeServiceMap,
    type ServiceMapState,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { parseEntries } from '../insights/tolerant'
import { namespaceOf } from './map-model'

const SECTION_STATES: Readonly<Record<NodeSection['freshness'], ServiceMapState>> = {
    current: 'ok',
    stale: 'stale',
    unknown: 'unknown',
    denied: 'denied',
    unsupported: 'unsupported',
}

/**
 * Converts the live `serviceMap` section to the shape of the server answer. The graph is marked partial when an entry
 * did not match the contract or an engine is not readable.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The map, or `undefined` when the section carries no data.
 */
export function readServiceMapSection(section: NodeSection | undefined): NodeServiceMap | undefined {
    const wire = parseSectionPayload(section, ServiceMapSectionSchema)
    if (section === undefined || wire === undefined || wire.nodes === undefined) return undefined
    const nodes = parseEntries(ServiceMapNodeSchema, wire.nodes)
    const edges = parseEntries(ServiceMapEdgeSchema, wire.edges)
    const engines = wire.engines ?? []
    return {
        state: SECTION_STATES[section.freshness],
        partial:
            section.partial || nodes.skipped + edges.skipped > 0 || engines.some((engine) => engine.status !== 'ok'),
        snapshotId: null,
        freshness: null,
        engines,
        graph: {
            nodes: nodes.entries.map(({ namespace, ...rest }) =>
                namespaceOf({ namespace }) === undefined ? rest : { ...rest, namespace },
            ),
            edges: edges.entries,
            trafficAccess: wire.trafficAccess ?? null,
            trafficWindow: wire.trafficWindow ?? null,
            traffic: wire.traffic ?? null,
        },
    }
}
