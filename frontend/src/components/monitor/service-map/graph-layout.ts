/**
 * Deterministic layered layout of the service map. The same graph always produces the same coordinates, whatever
 * order the nodes and edges arrive in, so the picture never reshuffles between two reads and a comparison with an
 * earlier topology looks the same. Nodes are layered from the sources of the edges to their targets, cycles are broken
 * by ignoring the edge that closes them, and the rows inside a layer are ordered by the position of their neighbors.
 * @module
 */
import type { ServiceMapEdge, ServiceMapNode } from '@fullstack-starter/shared'

/** Size of a node box and the gaps between boxes, in layout units. */
export const NODE_WIDTH = 176
export const NODE_HEIGHT = 44
export const COLUMN_GAP = 104
export const ROW_GAP = 16
const SWEEP_COUNT = 4
const LANE_SPACING = 7
const MIN_CURVE_REACH = 40
const LOOP_REACH = 56

/** A node with its position. `x` and `y` are the top left corner. */
export interface PlacedNode {
    readonly node: ServiceMapNode
    readonly x: number
    readonly y: number
    readonly layer: number
    readonly row: number
}

/** An edge with the path that draws it and the place of its label. */
export interface PlacedEdge {
    readonly key: string
    readonly edge: ServiceMapEdge
    readonly path: string
    readonly labelX: number
    readonly labelY: number
}

/** The whole picture. */
export interface GraphLayout {
    readonly nodes: readonly PlacedNode[]
    readonly byId: ReadonlyMap<string, PlacedNode>
    readonly edges: readonly PlacedEdge[]
    readonly width: number
    readonly height: number
    /** Edges that point at a node the graph does not contain, left out of the picture. */
    readonly danglingEdges: number
}

/** The fields that make an edge the same edge. A missing protocol or port is `undefined` or `null`. */
export interface EdgeIdentity {
    readonly from: string
    readonly to: string
    readonly type: string
    readonly protocol?: string | null
    readonly port?: number | null
}

/**
 * Identity of an edge: the two ends, the type, the protocol and the port. A configured and an observed edge
 * between the same nodes are two edges.
 * @param edge The edge.
 */
export function edgeKey(edge: EdgeIdentity): string {
    return `${edge.from}\u2192${edge.to}|${edge.type}|${edge.protocol ?? ''}|${edge.port ?? ''}`
}

function sortedUnique(values: Iterable<string>): string[] {
    return [...new Set(values)].sort()
}

function adjacency(ids: readonly string[], edges: readonly ServiceMapEdge[]): Map<string, string[]> {
    const known = new Set(ids)
    const next = new Map<string, string[]>(ids.map((id) => [id, []]))
    for (const { from, to } of edges) {
        if (from !== to && known.has(from) && known.has(to)) next.get(from)?.push(to)
    }
    for (const [id, targets] of next) next.set(id, sortedUnique(targets))
    return next
}

type Visit = 'open' | 'done'

function acyclicEdges(ids: readonly string[], next: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
    const state = new Map<string, Visit>()
    const kept = new Map<string, string[]>(ids.map((id) => [id, []]))
    for (const root of ids) {
        if (state.has(root)) continue
        const stack: { id: string; index: number }[] = [{ id: root, index: 0 }]
        state.set(root, 'open')
        while (stack.length > 0) {
            const frame = stack[stack.length - 1]
            const targets = next.get(frame.id) ?? []
            if (frame.index >= targets.length) {
                state.set(frame.id, 'done')
                stack.pop()
                continue
            }
            const target = targets[frame.index++]
            if (state.get(target) === 'open') continue
            kept.get(frame.id)?.push(target)
            if (!state.has(target)) {
                state.set(target, 'open')
                stack.push({ id: target, index: 0 })
            }
        }
    }
    return kept
}

function assignLayers(ids: readonly string[], dag: ReadonlyMap<string, readonly string[]>): Map<string, number> {
    const incoming = new Map<string, number>(ids.map((id) => [id, 0]))
    for (const targets of dag.values())
        for (const target of targets) incoming.set(target, (incoming.get(target) ?? 0) + 1)
    const layer = new Map<string, number>(ids.map((id) => [id, 0]))
    const ready = ids.filter((id) => incoming.get(id) === 0)
    while (ready.length > 0) {
        ready.sort()
        const id = ready.shift() as string
        for (const target of dag.get(id) ?? []) {
            layer.set(target, Math.max(layer.get(target) ?? 0, (layer.get(id) ?? 0) + 1))
            const left = (incoming.get(target) ?? 1) - 1
            incoming.set(target, left)
            if (left === 0) ready.push(target)
        }
    }
    return layer
}

function groupByLayer(ids: readonly string[], layer: ReadonlyMap<string, number>): string[][] {
    const columns: string[][] = []
    for (const id of ids) {
        const index = layer.get(id) ?? 0
        while (columns.length <= index) columns.push([])
        columns[index].push(id)
    }
    return columns
}

function neighbors(ids: readonly string[], edges: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
    const reverse = new Map<string, string[]>(ids.map((id) => [id, []]))
    for (const [from, targets] of edges) for (const to of targets) reverse.get(to)?.push(from)
    return reverse
}

function barycenter(
    id: string,
    related: ReadonlyMap<string, readonly string[]>,
    position: ReadonlyMap<string, number>,
    fallback: number,
): number {
    const spots = (related.get(id) ?? []).flatMap((other) => position.get(other) ?? [])
    return spots.length === 0 ? fallback : spots.reduce((sum, spot) => sum + spot, 0) / spots.length
}

function orderColumns(
    columns: string[][],
    forward: ReadonlyMap<string, readonly string[]>,
    backward: ReadonlyMap<string, readonly string[]>,
): string[][] {
    const ordered = columns.map((column) => [...column].sort())
    const positions = (): Map<string, number> =>
        new Map(ordered.flatMap((column) => column.map((id, index) => [id, index] as const)))
    for (let sweep = 0; sweep < SWEEP_COUNT; sweep++) {
        const down = sweep % 2 === 0
        const indexes = ordered.map((_, index) => index)
        for (const index of down ? indexes : indexes.reverse()) {
            const position = positions()
            const related = down ? backward : forward
            ordered[index] = [...ordered[index]]
                .map((id, rank) => ({ id, rank, score: barycenter(id, related, position, rank) }))
                .sort(
                    (left, right) =>
                        left.score - right.score || left.rank - right.rank || left.id.localeCompare(right.id),
                )
                .map(({ id }) => id)
        }
    }
    return ordered
}

function placeNodes(columns: readonly string[][], byId: ReadonlyMap<string, ServiceMapNode>): PlacedNode[] {
    const step = NODE_HEIGHT + ROW_GAP
    const tallest = Math.max(1, ...columns.map((column) => column.length))
    return columns.flatMap((column, layer) =>
        column.map((id, row) => ({
            node: byId.get(id) as ServiceMapNode,
            layer,
            row,
            x: layer * (NODE_WIDTH + COLUMN_GAP),
            y: row * step + ((tallest - column.length) * step) / 2,
        })),
    )
}

function lanes(edges: readonly ServiceMapEdge[]): Map<string, number> {
    const seen = new Map<string, number>()
    const lane = new Map<string, number>()
    for (const edge of edges) {
        const pair = [edge.from, edge.to].sort().join('|')
        const index = seen.get(pair) ?? 0
        seen.set(pair, index + 1)
        lane.set(edgeKey(edge), index)
    }
    return lane
}

function laneOffset(index: number): number {
    return Math.ceil(index / 2) * LANE_SPACING * (index % 2 === 0 ? 1 : -1)
}

function anchors(source: PlacedNode, target: PlacedNode, offset: number) {
    const sy = source.y + NODE_HEIGHT / 2 + offset
    const ty = target.y + NODE_HEIGHT / 2 + offset
    if (source.x < target.x) return { sx: source.x + NODE_WIDTH, sy, tx: target.x, ty, reach: 1 }
    if (source.x > target.x) return { sx: source.x, sy, tx: target.x + NODE_WIDTH, ty, reach: -1 }
    return { sx: source.x + NODE_WIDTH, sy, tx: target.x + NODE_WIDTH, ty, reach: 0 }
}

function placeEdge(edge: ServiceMapEdge, source: PlacedNode, target: PlacedNode, index: number): PlacedEdge {
    const { sx, sy, tx, ty, reach } = anchors(source, target, laneOffset(index))
    const dx = reach === 0 ? LOOP_REACH : Math.max(MIN_CURVE_REACH, Math.abs(tx - sx) / 2) * reach
    const path = `M${sx} ${sy} C${sx + dx} ${sy} ${tx - (reach === 0 ? -LOOP_REACH : dx)} ${ty} ${tx} ${ty}`
    return { key: edgeKey(edge), edge, path, labelX: (sx + tx) / 2, labelY: (sy + ty) / 2 }
}

/**
 * Lays out a graph.
 * @param nodes Nodes of the graph. A duplicate id keeps the first node.
 * @param edges Edges of the graph. An edge to a missing node is counted and left out.
 */
export function layoutGraph(nodes: readonly ServiceMapNode[], edges: readonly ServiceMapEdge[]): GraphLayout {
    const byNode = new Map<string, ServiceMapNode>()
    for (const node of nodes) if (!byNode.has(node.id)) byNode.set(node.id, node)
    const ids = [...byNode.keys()].sort()
    const forward = acyclicEdges(ids, adjacency(ids, edges))
    const columns = orderColumns(groupByLayer(ids, assignLayers(ids, forward)), forward, neighbors(ids, forward))
    const placed = placeNodes(columns, byNode)
    const byId = new Map(placed.map((entry) => [entry.node.id, entry]))
    const drawable = edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to))
    const unique = [...new Map(drawable.map((edge) => [edgeKey(edge), edge])).values()].sort((left, right) =>
        edgeKey(left).localeCompare(edgeKey(right)),
    )
    const lane = lanes(unique)
    const placedEdges = unique.map((edge) =>
        placeEdge(
            edge,
            byId.get(edge.from) as PlacedNode,
            byId.get(edge.to) as PlacedNode,
            lane.get(edgeKey(edge)) ?? 0,
        ),
    )
    return {
        nodes: placed,
        byId,
        edges: placedEdges,
        width: Math.max(0, ...placed.map((entry) => entry.x + NODE_WIDTH)),
        height: Math.max(0, ...placed.map((entry) => entry.y + NODE_HEIGHT)),
        danglingEdges: edges.length - drawable.length,
    }
}
