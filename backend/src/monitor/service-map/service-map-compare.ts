import type {
    ServiceMapEdge,
    ServiceMapEdgeRef,
    ServiceMapEngine,
    ServiceMapGraph,
    ServiceMapNode,
    ServiceMapNodeChange,
} from '@fullstack-starter/shared'
import { edgeKey, topologyGraph } from './service-map-build.js'
import { engineLabel, engineStatus, isNodeReadable } from './service-map-engines.js'

const ATTRIBUTE_FIELDS = ['kind', 'name', 'engine', 'cluster', 'namespace'] as const

/** One side of a comparison: a graph and the engine access of the delivery it came from. */
export type ComparedSide = { graph: ServiceMapGraph; engines: readonly ServiceMapEngine[] }

/** What differs between two graphs. */
export type GraphDifference = {
    skippedEngines: string[]
    nodes: { added: ServiceMapNode[]; removed: ServiceMapNode[]; changed: ServiceMapNodeChange[] }
    edges: { added: ServiceMapEdgeRef[]; removed: ServiceMapEdgeRef[] }
}

function indexById(nodes: readonly ServiceMapNode[]): Map<string, ServiceMapNode> {
    return new Map(nodes.map((node) => [node.id, node]))
}

function describeChange(earlier: ServiceMapNode, current: ServiceMapNode): ServiceMapNodeChange | null {
    const attributesChanged = ATTRIBUTE_FIELDS.some((field) => earlier[field] !== current[field])
    const instancesChanged =
        JSON.stringify([earlier.instances ?? [], earlier.addresses ?? []]) !==
        JSON.stringify([current.instances ?? [], current.addresses ?? []])
    if (!attributesChanged && !instancesChanged) return null
    return { id: current.id, name: current.name ?? null, instancesChanged, attributesChanged }
}

function toEdgeRef(edge: ServiceMapEdge): ServiceMapEdgeRef {
    return { from: edge.from, to: edge.to, type: edge.type, protocol: edge.protocol ?? null, port: edge.port ?? null }
}

function skippedEngineLabels(base: ComparedSide, current: ComparedSide): string[] {
    const unreadable = [...base.engines, ...current.engines].filter((engine) => engineStatus(engine) !== 'ok')
    return [...new Set(unreadable.map(engineLabel))].sort()
}

/**
 * Compares an earlier graph with a later one. A node, and every edge that touches it, is only compared when the access
 * to its engine was granted on both sides, so a missing or denied engine is never reported as removed services.
 * Only the topology is compared: observed edges, the `external` nodes they lead to and traffic counts are measurements
 * of one sample and not topology, so they never appear in the difference.
 * @param base The earlier graph.
 * @param current The later graph.
 */
export function compareGraphs(base: ComparedSide, current: ComparedSide): GraphDifference {
    const earlier = topologyGraph(base.graph)
    const later = topologyGraph(current.graph)
    const earlierNodes = indexById(earlier.nodes)
    const laterNodes = indexById(later.nodes)
    const known = new Map([...earlierNodes, ...laterNodes])
    const comparable = (node: ServiceMapNode) =>
        isNodeReadable(node, base.engines) && isNodeReadable(node, current.engines)
    const comparableEdge = (edge: ServiceMapEdge) =>
        [edge.from, edge.to].every((id) => {
            const node = known.get(id)
            return node === undefined || comparable(node)
        })
    const earlierEdges = new Set(earlier.edges.map(edgeKey))
    const laterEdges = new Set(later.edges.map(edgeKey))
    const changed = later.nodes.flatMap((node) => {
        const earlier = earlierNodes.get(node.id)
        if (!earlier || !comparable(node) || !comparable(earlier)) return []
        const change = describeChange(earlier, node)
        return change ? [change] : []
    })
    return {
        skippedEngines: skippedEngineLabels(base, current),
        nodes: {
            added: later.nodes.filter((node) => !earlierNodes.has(node.id) && comparable(node)),
            removed: earlier.nodes.filter((node) => !laterNodes.has(node.id) && comparable(node)),
            changed,
        },
        edges: {
            added: later.edges
                .filter((edge) => !earlierEdges.has(edgeKey(edge)) && comparableEdge(edge))
                .map(toEdgeRef),
            removed: earlier.edges
                .filter((edge) => !laterEdges.has(edgeKey(edge)) && comparableEdge(edge))
                .map(toEdgeRef),
        },
    }
}
