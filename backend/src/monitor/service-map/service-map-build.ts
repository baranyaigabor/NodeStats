import { createHash } from 'node:crypto'
import type { z } from 'zod'
import {
    SERVICE_MAP_MAX_EDGES,
    SERVICE_MAP_MAX_NODES,
    ServiceMapEdgeSchema,
    ServiceMapNodeSchema,
    type ServiceMapEdge,
    type ServiceMapEngine,
    type ServiceMapGraph,
    type ServiceMapNode,
    type ServiceMapSection,
} from '@fullstack-starter/shared'
import { isNodeReadable } from './service-map-engines.js'

const COUNT_FIELDS = ['requests', 'errors', 'bytes'] as const
const NODE_ATTRIBUTES = ['kind', 'name', 'engine', 'cluster', 'namespace'] as const
const MAX_INSTANCES = 256
const MAX_ADDRESSES = 64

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

function largestCount(entries: readonly ServiceMapEdge[], field: (typeof COUNT_FIELDS)[number]): number | undefined {
    const values = entries.map((entry) => entry[field]).filter((value): value is number => value !== undefined)
    return values.length > 0 ? Math.max(...values) : undefined
}

function mergeEdges(entries: Group<ServiceMapEdge>): ServiceMapEdge {
    const [first] = entries
    return withoutUndefined({
        from: first.from,
        to: first.to,
        type: first.type,
        protocol: first.protocol,
        port: first.port,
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

function carriedGraph(previous: ServiceMapGraph | null, engines: readonly ServiceMapEngine[]): ServiceMapGraph {
    const nodes = (previous?.nodes ?? []).filter((node) => !isNodeReadable(node, engines))
    const ids = new Set(nodes.map((node) => node.id))
    const edges = (previous?.edges ?? []).filter((edge) => ids.has(edge.from) && ids.has(edge.to))
    return { nodes, edges, trafficWindow: null }
}

function limited<Item>(items: Item[], max: number): { items: Item[]; cut: boolean } {
    return items.length > max ? { items: items.slice(0, max), cut: true } : { items, cut: false }
}

/**
 * Builds the canonical graph of a delivery. Nodes and edges are validated one by one, an entry that fails or that
 * points at a node that is not in the graph is left out and marks the graph partial. Nodes of an engine that the
 * delivery could not read are not taken from the delivery. Instead the nodes the previous graph knew of that engine
 * are carried over, so an engine without access never makes its services disappear.
 *
 * The result does not depend on the order of the entries of the delivery.
 * @param section Validated section of the delivery.
 * @param engines Access of the engines of the delivery.
 * @param previous Graph that was stored before, if any.
 */
export function buildGraph(
    section: Pick<ServiceMapSection, 'nodes' | 'edges' | 'trafficWindow'>,
    engines: readonly ServiceMapEngine[],
    previous: ServiceMapGraph | null,
): BuiltGraph {
    const parsedNodes = parseEntries(section.nodes ?? [], ServiceMapNodeSchema)
    const readable = parsedNodes.valid.filter((node) => isNodeReadable(node, engines))
    const carried = carriedGraph(previous, engines)
    const fresh = canonicalNodes(readable)
    const freshIds = new Set(fresh.map((node) => node.id))
    const nodes = canonicalNodes([...fresh, ...carried.nodes.filter((node) => !freshIds.has(node.id))])
    const nodeIds = new Set(nodes.map((node) => node.id))
    const parsedEdges = parseEntries(section.edges ?? [], ServiceMapEdgeSchema)
    const attached = parsedEdges.valid.filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to))
    const freshKeys = new Set(attached.map(edgeKey))
    const edges = canonicalEdges([...attached, ...carried.edges.filter((edge) => !freshKeys.has(edgeKey(edge)))])
    const cutNodes = limited(nodes, SERVICE_MAP_MAX_NODES)
    const keptIds = new Set(cutNodes.items.map((node) => node.id))
    const cutEdges = limited(
        edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to)),
        SERVICE_MAP_MAX_EDGES,
    )
    const dropped =
        parsedNodes.invalid +
        (parsedNodes.valid.length - readable.length) +
        (parsedEdges.valid.length - attached.length) +
        parsedEdges.invalid
    return {
        graph: { nodes: cutNodes.items, edges: cutEdges.items, trafficWindow: section.trafficWindow ?? null },
        partial: dropped > 0 || cutNodes.cut || cutEdges.cut,
    }
}

/**
 * The part of a graph that defines its topology: which services exist, how they are attributed and which edges connect
 * them. Counts, traffic window, instances and addresses are left out, so a restarted pod or a busier edge is not a
 * topology change.
 * @param graph Canonical graph.
 */
export function topologyHash(graph: ServiceMapGraph): string {
    const nodes = graph.nodes.map((node) => [node.id, ...NODE_ATTRIBUTES.map((field) => node[field] ?? null)])
    const edges = graph.edges.map((edge) => edgeKey(edge))
    return createHash('sha256').update(JSON.stringify({ nodes, edges })).digest('hex')
}

/**
 * The graph as an earlier topology keeps it. Measured counts and the traffic window belong to the moment of their
 * measurement, so an earlier topology never shows them as if they were still valid.
 * @param graph Canonical graph.
 */
export function topologyGraph(graph: ServiceMapGraph): ServiceMapGraph {
    const edges = graph.edges.map((edge) =>
        withoutUndefined({ from: edge.from, to: edge.to, type: edge.type, protocol: edge.protocol, port: edge.port }),
    )
    return { nodes: graph.nodes, edges, trafficWindow: null }
}
