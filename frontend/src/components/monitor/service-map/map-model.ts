/**
 * View model of the service map: the wording of the access state and of the engines, the display name of a node, the
 * connections of a selected node and the overlay that a comparison with an earlier topology puts on the graph. The map
 * never shows a missing or denied source as an empty map, so the state decides what is said before the graph is
 * drawn. Everything here is pure.
 * @module
 */
import type {
    NodeServiceMap,
    ServiceMapComparison,
    ServiceMapEdge,
    ServiceMapEdgeRef,
    ServiceMapEngine,
    ServiceMapNode,
    ServiceMapState,
} from '@fullstack-starter/shared'
import { edgeKey, type EdgeIdentity, type GraphLayout, type PlacedEdge, type PlacedNode } from './graph-layout'

/** Weight of a state or an engine. */
export type MapTone = 'ok' | 'warn' | 'danger' | 'muted'

/** How a state is worded. */
export interface MapStateView {
    readonly label: string
    readonly tone: MapTone
    readonly detail: string
}

/** Wording of every access state of the map. */
export const MAP_STATE_VIEWS: Readonly<Record<ServiceMapState, MapStateView>> = {
    ok: { label: 'Current', tone: 'ok', detail: 'The latest delivery is current and every engine was readable.' },
    stale: {
        label: 'Stale',
        tone: 'warn',
        detail: 'The latest delivery is older than one hour. The graph is the last known topology.',
    },
    unknown: {
        label: 'Unknown',
        tone: 'muted',
        detail: 'The agent could not tell what runs here. The graph, if any, is the last known topology.',
    },
    denied: {
        label: 'Permission missing',
        tone: 'danger',
        detail: 'The agent may not read the container engine. The graph, if any, is the last known topology.',
    },
    unsupported: {
        label: 'Not available',
        tone: 'muted',
        detail: 'No supported container engine was found on this host.',
    },
    none: { label: 'No map yet', tone: 'muted', detail: 'The host has not delivered a service map yet.' },
}

/**
 * Whether the graph of a map is what runs now. A graph of any other state is the last known one and is drawn with
 * a notice.
 * @param map The map.
 */
export function isCurrentMap(map: NodeServiceMap): boolean {
    return map.state === 'ok' && map.freshness?.stale !== true
}

/** Wording of an engine of the node. */
export interface EngineView {
    readonly key: string
    readonly label: string
    readonly status: ServiceMapEngine['status']
    readonly tone: MapTone
}

const ENGINE_TONES: Readonly<Record<NonNullable<ServiceMapEngine['status']>, MapTone>> = {
    ok: 'ok',
    stale: 'warn',
    unknown: 'muted',
    denied: 'danger',
    unsupported: 'muted',
}

/**
 * Words the access to every engine. An engine that is not readable contributes no nodes, and that is said here
 * and not shown as an empty map.
 * @param engines Engines the map lists.
 */
export function engineViews(engines: readonly ServiceMapEngine[]): EngineView[] {
    return engines.map((engine) => ({
        key: `${engine.engine}/${engine.cluster ?? ''}`,
        label: engine.cluster ? `${engine.engine} ${engine.cluster}` : engine.engine,
        status: engine.status,
        tone: ENGINE_TONES[engine.status ?? 'unknown'],
    }))
}

/**
 * Engines that cannot be read and so leave a hole in the graph.
 * @param engines Engines the map lists.
 */
export function unreadableEngines(engines: readonly ServiceMapEngine[]): EngineView[] {
    return engineViews(engines).filter((engine) => engine.status !== 'ok')
}

/** What a graph without nodes means. */
export interface EmptyMapNote {
    readonly title: string
    readonly detail: string
}

/**
 * Words a graph that has no nodes. It is a real empty map only when the delivery is current and every engine was
 * readable. A map that is current but missed an engine proves nothing, and any other map is the last known one.
 * @param map The map.
 */
export function describeEmptyMap(map: NodeServiceMap): EmptyMapNote {
    if (!isCurrentMap(map)) {
        return {
            title: 'The last known map is empty',
            detail: 'Nothing was known the last time the map was delivered.',
        }
    }
    if (map.partial || unreadableEngines(map.engines).length > 0) {
        return {
            title: 'No nodes from the sources that could be read',
            detail: 'An engine or an entry could not be read, so this does not prove that nothing runs.',
        }
    }
    return {
        title: 'The map is empty',
        detail: 'Every engine was readable and nothing runs that the map covers. This is a real empty map.',
    }
}

const EXTERNAL_KIND = 'external'

/**
 * Display name of a node: the name when the agent gave one, otherwise the last segment of the stable id. An
 * `external` node stands for the endpoints of one address class and never names an address, so it reads as such.
 * @param node The node.
 */
export function nodeTitle(node: ServiceMapNode): string {
    const segments = node.id.split('/').filter(Boolean)
    const base = node.name || (segments[segments.length - 1] ?? node.id)
    return node.kind === EXTERNAL_KIND ? `External ${base}` : base
}

/** Namespace segment the agent writes for an object that has no namespace. It is a placeholder and not a name. */
export const NO_NAMESPACE = '_'

/**
 * Namespace of a node as a reader should see it.
 * @param node The node.
 * @returns The namespace, or `undefined` when the node has none or carries the placeholder of the agent.
 */
export function namespaceOf(node: Pick<ServiceMapNode, 'namespace'>): string | undefined {
    return node.namespace === NO_NAMESPACE || node.namespace === '' ? undefined : node.namespace
}

/**
 * Second line of a node: its kind and the place it belongs to, which is its namespace or else its engine.
 * @param node The node.
 */
export function nodeSubtitle(node: ServiceMapNode): string {
    return [node.kind, namespaceOf(node) ?? node.engine].filter(Boolean).join(' · ')
}

/** Counters of a map. */
export interface MapCounts {
    readonly nodes: number
    readonly edges: number
    readonly configured: number
    readonly observed: number
}

/**
 * Counts the nodes and edges of a graph.
 * @param nodes Nodes of the graph.
 * @param edges Edges of the graph.
 */
export function countGraph(nodes: readonly ServiceMapNode[], edges: readonly ServiceMapEdge[]): MapCounts {
    return {
        nodes: nodes.length,
        edges: edges.length,
        configured: edges.filter((edge) => edge.type === 'configured').length,
        observed: edges.filter((edge) => edge.type === 'observed').length,
    }
}

/**
 * Whether an edge carries a measured number. An edge without one says nothing about traffic, which is not the same as
 * no traffic.
 * @param edge The edge.
 */
export function hasMeasuredTraffic(edge: ServiceMapEdge): boolean {
    return edge.requests !== undefined || edge.errors !== undefined || edge.bytes !== undefined
}

/** The edges that touch a node. */
export interface Connections {
    readonly incoming: readonly PlacedEdge[]
    readonly outgoing: readonly PlacedEdge[]
}

/**
 * Finds the edges that end and start at a node.
 * @param layout The layout.
 * @param nodeId The node.
 */
export function connectionsOf(layout: GraphLayout, nodeId: string): Connections {
    return {
        incoming: layout.edges.filter(({ edge }) => edge.to === nodeId && edge.from !== nodeId),
        outgoing: layout.edges.filter(({ edge }) => edge.from === nodeId),
    }
}

/** What to emphasize while a node is selected: the node, its neighbors and the edges between them. */
export interface Emphasis {
    readonly nodes: ReadonlySet<string>
    readonly edges: ReadonlySet<string>
}

/**
 * Collects what the selection touches.
 * @param layout The layout.
 * @param nodeId The selected node, or `undefined` when none is selected.
 */
export function emphasisOf(layout: GraphLayout, nodeId: string | undefined): Emphasis {
    if (nodeId === undefined) return { nodes: new Set(), edges: new Set() }
    const { incoming, outgoing } = connectionsOf(layout, nodeId)
    const touching = [...incoming, ...outgoing]
    return {
        nodes: new Set([nodeId, ...touching.flatMap(({ edge }) => [edge.from, edge.to])]),
        edges: new Set(touching.map(({ key }) => key)),
    }
}

/** What a comparison changes on the graph. */
export interface CompareOverlay {
    readonly addedNodes: ReadonlySet<string>
    readonly changedNodes: ReadonlySet<string>
    readonly addedEdges: ReadonlySet<string>
    readonly removedNodes: readonly ServiceMapNode[]
    readonly removedEdges: readonly ServiceMapEdgeRef[]
    readonly skippedEngines: readonly string[]
}

/** The overlay of no comparison: nothing is marked. */
export const EMPTY_OVERLAY: CompareOverlay = {
    addedNodes: new Set(),
    changedNodes: new Set(),
    addedEdges: new Set(),
    removedNodes: [],
    removedEdges: [],
    skippedEngines: [],
}

/**
 * Turns a comparison into marks for the graph. Nodes and edges that are gone are not in the current graph, so they
 * are listed beside it and not drawn.
 * @param comparison Answer of the server.
 */
export function buildOverlay(comparison: ServiceMapComparison): CompareOverlay {
    return {
        addedNodes: new Set(comparison.nodes.added.map((node) => node.id)),
        changedNodes: new Set(comparison.nodes.changed.map((node) => node.id)),
        addedEdges: new Set(comparison.edges.added.map(edgeKey)),
        removedNodes: comparison.nodes.removed,
        removedEdges: comparison.edges.removed,
        skippedEngines: comparison.skippedEngines,
    }
}

/**
 * Whether a comparison found any difference.
 * @param overlay The overlay of the comparison.
 */
export function hasDifferences(overlay: CompareOverlay): boolean {
    return (
        overlay.addedNodes.size > 0 ||
        overlay.changedNodes.size > 0 ||
        overlay.addedEdges.size > 0 ||
        overlay.removedNodes.length > 0 ||
        overlay.removedEdges.length > 0
    )
}

/**
 * Sentence for an edge: the two ends, the type and the protocol and port when known.
 * @param edge The edge or the reference of a comparison.
 */
export function describeEdge(edge: EdgeIdentity): string {
    const where = [edge.protocol, edge.port === null || edge.port === undefined ? undefined : String(edge.port)]
        .filter(Boolean)
        .join('/')
    return `${edge.from} → ${edge.to} (${edge.type}${where ? `, ${where}` : ''})`
}

/** One measured number of an edge. */
export interface TrafficPart {
    readonly unit: 'requests' | 'errors' | 'bytes' | 'connections'
    readonly value: number
}

/**
 * The measured numbers of an edge, in a fixed order. A number the source did not report is absent and never zero.
 * @param edge The edge.
 */
export function trafficParts(edge: ServiceMapEdge): TrafficPart[] {
    const parts: TrafficPart[] = []
    if (edge.requests !== undefined) parts.push({ unit: 'requests', value: edge.requests })
    if (edge.errors !== undefined) parts.push({ unit: 'errors', value: edge.errors })
    if (edge.bytes !== undefined) parts.push({ unit: 'bytes', value: edge.bytes })
    if (edge.connections !== undefined) parts.push({ unit: 'connections', value: edge.connections })
    return parts
}

const ELLIPSIS = '…'

/**
 * Shortens a label for a box of fixed width. The full text stays available as a tooltip.
 * @param text Label to shorten.
 * @param maxLength Most characters to keep, including the ellipsis.
 */
export function truncateLabel(text: string, maxLength: number): string {
    return text.length <= maxLength ? text : `${text.slice(0, Math.max(1, maxLength - 1))}${ELLIPSIS}`
}

/**
 * The node with the most edges, which is where a graph too large to be seen at once is best started from. Ties go to
 * the node that comes first in the layout, so the start is the same on every read.
 * @param layout The layout.
 */
export function busiestNode(layout: GraphLayout): PlacedNode | undefined {
    const degree = new Map<string, number>()
    for (const { edge } of layout.edges) {
        degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1)
        degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1)
    }
    let busiest: PlacedNode | undefined
    for (const placed of layout.nodes) {
        if (busiest === undefined || (degree.get(placed.node.id) ?? 0) > (degree.get(busiest.node.id) ?? 0)) {
            busiest = placed
        }
    }
    return busiest
}

/** The nodes a search found, best first, and how many matched in all. */
export interface NodeMatches {
    readonly matches: readonly PlacedNode[]
    readonly total: number
}

function searchText(node: ServiceMapNode): string {
    return [nodeTitle(node), nodeSubtitle(node), node.id].join(' ').toLowerCase()
}

/**
 * Finds the nodes that contain every word of a search in their name, kind, namespace, engine or id. A node whose
 * name starts with the first word comes first, the others follow by name, and a blank search finds nothing.
 * @param nodes Placed nodes of the graph.
 * @param query Text the user typed.
 * @param limit Most nodes to return.
 */
export function findNodes(nodes: readonly PlacedNode[], query: string, limit: number): NodeMatches {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return { matches: [], total: 0 }
    const matching = nodes.filter(({ node }) => {
        const text = searchText(node)
        return words.every((word) => text.includes(word))
    })
    const rank = ({ node }: PlacedNode) => (nodeTitle(node).toLowerCase().startsWith(words[0]) ? 0 : 1)
    const ordered = [...matching].sort(
        (left, right) =>
            rank(left) - rank(right) ||
            nodeTitle(left.node).localeCompare(nodeTitle(right.node)) ||
            left.node.id.localeCompare(right.node.id),
    )
    return { matches: ordered.slice(0, limit), total: matching.length }
}
