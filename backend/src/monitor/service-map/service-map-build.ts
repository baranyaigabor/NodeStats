import { createHash } from 'node:crypto'
import type { z } from 'zod'
import {
    SERVICE_MAP_MAX_EDGES,
    SERVICE_MAP_MAX_NODES,
    SERVICE_MAP_MAX_OBSERVED_EDGES,
    ServiceMapEdgeSchema,
    ServiceMapNodeSchema,
    type ServiceMapEdge,
    type ServiceMapEngine,
    type ServiceMapGraph,
    type ServiceMapNode,
    type ServiceMapSection,
} from '@fullstack-starter/shared'
import { isNodeReadable } from './service-map-engines.js'

const NODE_ATTRIBUTES = ['kind', 'name', 'engine', 'cluster', 'namespace'] as const
const MAX_INSTANCES = 256
const MAX_ADDRESSES = 64
const EXTERNAL_NODE_KIND = 'external'

type Group<Item> = [Item, ...Item[]]
type ServiceMapAddress = NonNullable<ServiceMapNode['addresses']>[number]

/** A graph and whether anything the delivery described had to be left out of it. */
export type BuiltGraph = { graph: ServiceMapGraph; partial: boolean }

function compareText(left: string, right: string): number {
    if (left < right) return -1
    return left > right ? 1 : 0
}

function withoutUndefined<Value extends object>(value: Value): Value {
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Value
}

function sortedUnique(values: readonly string[]): string[] {
    return [...new Set(values)].sort(compareText)
}

function sortedAddresses(addresses: readonly ServiceMapAddress[]): ServiceMapAddress[] {
    const unique = new Map(addresses.map((entry) => [JSON.stringify([entry.network, entry.address]), entry]))
    return [...unique.entries()].sort(([left], [right]) => compareText(left, right)).map(([, entry]) => entry)
}

function smallestText(values: readonly (string | undefined)[]): string | undefined {
    return values.filter((value): value is string => value !== undefined).sort(compareText)[0]
}

function nonEmpty<Item>(items: Item[]): Item[] | undefined {
    return items.length > 0 ? items : undefined
}

/**
 * Merges the entries that describe one node id. Scalar attributes take the smallest reported value, so the result does
 * not depend on the order of the entries, and instances and addresses are united.
 * @param entries Entries with the same node id.
 */
export function mergeNodes(entries: Group<ServiceMapNode>): ServiceMapNode {
    const instances = sortedUnique(entries.flatMap((entry) => entry.instances ?? [])).slice(0, MAX_INSTANCES)
    const addresses = sortedAddresses(entries.flatMap((entry) => entry.addresses ?? [])).slice(0, MAX_ADDRESSES)
    return withoutUndefined({
        id: entries[0].id,
        kind: smallestText(entries.map((entry) => entry.kind)),
        name: smallestText(entries.map((entry) => entry.name)),
        engine: smallestText(entries.map((entry) => entry.engine)),
        cluster: smallestText(entries.map((entry) => entry.cluster)),
        namespace: smallestText(entries.map((entry) => entry.namespace)),
        instances: nonEmpty(instances),
        addresses: nonEmpty(addresses),
    })
}

/**
 * The identity of an edge. The counts are measurements and are not part of it.
 * @param edge Edge of a graph.
 */
export function edgeKey(edge: Pick<ServiceMapEdge, 'from' | 'to' | 'type' | 'protocol' | 'port'>): string {
    return JSON.stringify([edge.from, edge.to, edge.type, edge.protocol ?? null, edge.port ?? null])
}

type CountField = 'connections' | 'requests' | 'errors' | 'bytes'

function largestCount(entries: readonly ServiceMapEdge[], field: CountField): number | undefined {
    const values = entries.map((entry) => entry[field]).filter((value): value is number => value !== undefined)
    return values.length > 0 ? Math.max(...values) : undefined
}

function mergeEdges(entries: Group<ServiceMapEdge>): ServiceMapEdge {
    const [first] = entries
    return withoutUndefined({
        from: first.from,
        to: first.to,
        type: first.type,
        relation: smallestText(entries.map((entry) => entry.relation)),
        protocol: first.protocol,
        port: first.port,
        connections: largestCount(entries, 'connections'),
        requests: largestCount(entries, 'requests'),
        errors: largestCount(entries, 'errors'),
        bytes: largestCount(entries, 'bytes'),
    })
}

function groupBy<Item>(items: readonly Item[], keyOf: (item: Item) => string): Map<string, Group<Item>> {
    const groups = new Map<string, Group<Item>>()
    for (const item of items) {
        const key = keyOf(item)
        const group = groups.get(key)
        if (group) group.push(item)
        else groups.set(key, [item])
    }
    return groups
}

function parseEntries<Schema extends z.ZodType>(
    entries: readonly unknown[],
    schema: Schema,
): { valid: z.output<Schema>[]; invalid: number } {
    const valid: z.output<Schema>[] = []
    for (const entry of entries) {
        const parsed = schema.safeParse(entry)
        if (parsed.success) valid.push(parsed.data)
    }
    return { valid, invalid: entries.length - valid.length }
}

function canonicalNodes(nodes: readonly ServiceMapNode[]): ServiceMapNode[] {
    const merged = [...groupBy(nodes, (node) => node.id).values()].map(mergeNodes)
    return merged.sort((left, right) => compareText(left.id, right.id))
}

function canonicalEdges(edges: readonly ServiceMapEdge[]): ServiceMapEdge[] {
    const merged = [...groupBy(edges, edgeKey).entries()].map(([key, group]) => ({ key, edge: mergeEdges(group) }))
    return merged.sort((left, right) => compareText(left.key, right.key)).map(({ edge }) => edge)
}

function isTopologyNode(node: ServiceMapNode): boolean {
    return node.kind !== EXTERNAL_NODE_KIND
}

function isTopologyEdge(edge: ServiceMapEdge): boolean {
    return edge.type === 'configured'
}

function carriedGraph(previous: ServiceMapGraph | null, engines: readonly ServiceMapEngine[]): ServiceMapGraph {
    const nodes = (previous?.nodes ?? []).filter((node) => isTopologyNode(node) && !isNodeReadable(node, engines))
    const ids = new Set(nodes.map((node) => node.id))
    const edges = (previous?.edges ?? []).filter(
        (edge) => isTopologyEdge(edge) && ids.has(edge.from) && ids.has(edge.to),
    )
    return { nodes, edges, trafficAccess: null, trafficWindow: null, traffic: null }
}

function byConnectionsThenKey(left: ServiceMapEdge, right: ServiceMapEdge): number {
    return (right.connections ?? 0) - (left.connections ?? 0) || compareText(edgeKey(left), edgeKey(right))
}

/**
 * Keeps the busiest observed edges up to the bound. Configured edges are never cut here.
 * @param edges Canonical edges.
 */
function limitObserved(edges: ServiceMapEdge[]): { items: ServiceMapEdge[]; cut: boolean } {
    const observed = edges.filter((edge) => !isTopologyEdge(edge))
    if (observed.length <= SERVICE_MAP_MAX_OBSERVED_EDGES) return { items: edges, cut: false }
    const kept = new Set(
        observed
            .sort(byConnectionsThenKey)
            .slice(0, SERVICE_MAP_MAX_OBSERVED_EDGES)
            .map((edge) => edgeKey(edge)),
    )
    return { items: edges.filter((edge) => isTopologyEdge(edge) || kept.has(edgeKey(edge))), cut: true }
}

function limited<Item>(items: Item[], max: number): { items: Item[]; cut: boolean } {
    return items.length > max ? { items: items.slice(0, max), cut: true } : { items, cut: false }
}

type GraphSource = Pick<ServiceMapSection, 'nodes' | 'edges' | 'trafficAccess' | 'trafficWindow' | 'traffic'>

function mergedNodes(
    parsed: readonly ServiceMapNode[],
    engines: readonly ServiceMapEngine[],
    carried: readonly ServiceMapNode[],
): { nodes: ServiceMapNode[]; skipped: number } {
    const readable = parsed.filter((node) => isNodeReadable(node, engines))
    const fresh = canonicalNodes(readable)
    const freshIds = new Set(fresh.map((node) => node.id))
    const nodes = canonicalNodes([...fresh, ...carried.filter((node) => !freshIds.has(node.id))])
    return { nodes, skipped: parsed.length - readable.length }
}

function mergedEdges(
    parsed: readonly ServiceMapEdge[],
    nodeIds: ReadonlySet<string>,
    carried: readonly ServiceMapEdge[],
): { edges: ServiceMapEdge[]; unattached: number } {
    const attached = parsed.filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to))
    const freshKeys = new Set(attached.map(edgeKey))
    const edges = canonicalEdges([...attached, ...carried.filter((edge) => !freshKeys.has(edgeKey(edge)))])
    return { edges, unattached: parsed.length - attached.length }
}

/**
 * Builds the canonical graph of a delivery. Nodes and edges are validated one by one, an entry that fails or that
 * points at a node that is not in the graph is left out and marks the graph partial. Nodes of an engine that the
 * delivery could not read are not taken from the delivery. Instead the configured part of the previous graph for that
 * engine is carried over, so an engine without access never makes its services disappear. Observed edges are
 * measurements of one sample and are never carried over. At most `SERVICE_MAP_MAX_OBSERVED_EDGES` of them are kept,
 * the busiest first, and a cut marks the graph partial.
 *
 * The result does not depend on the order of the entries of the delivery.
 * @param section Validated section of the delivery.
 * @param engines Access of the engines of the delivery.
 * @param previous Graph that was stored before, if any.
 */
export function buildGraph(
    section: GraphSource,
    engines: readonly ServiceMapEngine[],
    previous: ServiceMapGraph | null,
): BuiltGraph {
    const parsedNodes = parseEntries(section.nodes ?? [], ServiceMapNodeSchema)
    const parsedEdges = parseEntries(section.edges ?? [], ServiceMapEdgeSchema)
    const carried = carriedGraph(previous, engines)
    const merged = mergedNodes(parsedNodes.valid, engines, carried.nodes)
    const cutNodes = limited(merged.nodes, SERVICE_MAP_MAX_NODES)
    const keptIds = new Set(cutNodes.items.map((node) => node.id))
    const edges = mergedEdges(parsedEdges.valid, new Set(merged.nodes.map((node) => node.id)), carried.edges)
    const observed = limitObserved(edges.edges)
    const cutEdges = limited(
        observed.items.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to)),
        SERVICE_MAP_MAX_EDGES,
    )
    const dropped = parsedNodes.invalid + merged.skipped + edges.unattached + parsedEdges.invalid
    return {
        graph: {
            nodes: cutNodes.items,
            edges: cutEdges.items,
            trafficAccess: section.trafficAccess ?? null,
            trafficWindow: section.trafficWindow ?? null,
            traffic: section.traffic ?? null,
        },
        partial: dropped > 0 || cutNodes.cut || cutEdges.cut || observed.cut,
    }
}

/**
 * The part of a graph that defines its topology: the configured nodes and edges. An observed edge, and the `external`
 * node that exists only for observed edges, is a measurement of one sample that comes and goes with the traffic, so it
 * is not a topology change and is left out. Counts, traffic summary, traffic window, instances and addresses are left
 * out as well, so a restarted pod or a busier edge is not a topology change either.
 * @param graph Canonical graph.
 */
export function topologyGraph(graph: ServiceMapGraph): ServiceMapGraph {
    const edges = graph.edges.filter(isTopologyEdge).map((edge) =>
        withoutUndefined({
            from: edge.from,
            to: edge.to,
            type: edge.type,
            relation: edge.relation,
            protocol: edge.protocol,
            port: edge.port,
        }),
    )
    const nodes = graph.nodes.filter(isTopologyNode)
    return { nodes, edges, trafficAccess: null, trafficWindow: null, traffic: null }
}

/**
 * The graph without what the `trafficSummary` capability adds: the observed edges, the `external` nodes that exist for
 * them, the traffic summary and its window. The access state becomes `unsupported`, the answer while the capability is
 * not granted, so a missing observed edge is never read as no traffic. The configured nodes and edges stay as they are.
 * @param graph Canonical graph.
 */
export function withoutTraffic(graph: ServiceMapGraph): ServiceMapGraph {
    return {
        nodes: graph.nodes.filter(isTopologyNode),
        edges: graph.edges.filter(isTopologyEdge),
        trafficAccess: 'unsupported',
        trafficWindow: null,
        traffic: null,
    }
}

/**
 * Whether a graph holds anything {@link withoutTraffic} would remove or change.
 * @param graph Canonical graph.
 */
export function carriesTraffic(graph: ServiceMapGraph): boolean {
    return (
        graph.trafficAccess !== 'unsupported' ||
        graph.trafficWindow !== null ||
        graph.traffic !== null ||
        !graph.nodes.every(isTopologyNode) ||
        !graph.edges.every(isTopologyEdge)
    )
}

/**
 * Hash of the topology of a graph: which services exist, how they are attributed and which configured edges connect
 * them. Measured traffic is not part of it.
 * @param graph Canonical graph.
 */
export function topologyHash(graph: ServiceMapGraph): string {
    const topology = topologyGraph(graph)
    const nodes = topology.nodes.map((node) => [node.id, ...NODE_ATTRIBUTES.map((field) => node[field] ?? null)])
    const edges = topology.edges.map((edge) => edgeKey(edge))
    return createHash('sha256').update(JSON.stringify({ nodes, edges })).digest('hex')
}
