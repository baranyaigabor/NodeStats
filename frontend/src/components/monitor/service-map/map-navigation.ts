/**
 * Keyboard navigation between the nodes of the service map. An arrow key moves the selection to the nearest node in
 * that direction, judged on the positions of the layout, so it follows what the viewer sees and not the order of
 * the data.
 * @module
 */
import { NODE_HEIGHT, NODE_WIDTH, type GraphLayout, type PlacedNode } from './graph-layout'

/** Directions of the arrow keys. */
export type Direction = 'left' | 'right' | 'up' | 'down'

const CROSS_AXIS_WEIGHT = 2.5

interface Offset {
    readonly along: number
    readonly across: number
}

function center(node: PlacedNode): { x: number; y: number } {
    return { x: node.x + NODE_WIDTH / 2, y: node.y + NODE_HEIGHT / 2 }
}

function offsetOf(from: PlacedNode, to: PlacedNode, direction: Direction): Offset {
    const a = center(from)
    const b = center(to)
    switch (direction) {
        case 'right':
            return { along: b.x - a.x, across: Math.abs(b.y - a.y) }
        case 'left':
            return { along: a.x - b.x, across: Math.abs(b.y - a.y) }
        case 'down':
            return { along: b.y - a.y, across: Math.abs(b.x - a.x) }
        case 'up':
            return { along: a.y - b.y, across: Math.abs(b.x - a.x) }
        default: {
            const unreachable: never = direction
            return unreachable
        }
    }
}

/**
 * Finds the node an arrow key moves to.
 * @param layout The layout.
 * @param fromId Selected node.
 * @param direction Arrow key.
 * @returns The id of the nearest node in that direction, or `undefined` when there is none.
 */
export function neighborInDirection(layout: GraphLayout, fromId: string, direction: Direction): string | undefined {
    const from = layout.byId.get(fromId)
    if (from === undefined) return undefined
    let best: { id: string; cost: number } | undefined
    for (const candidate of layout.nodes) {
        if (candidate.node.id === fromId) continue
        const { along, across } = offsetOf(from, candidate, direction)
        if (along <= 0) continue
        const cost = along + across * CROSS_AXIS_WEIGHT
        if (best === undefined || cost < best.cost || (cost === best.cost && candidate.node.id < best.id)) {
            best = { id: candidate.node.id, cost }
        }
    }
    return best?.id
}

/**
 * Node the selection starts on: the first one in reading order of the layout.
 * @param layout The layout.
 */
export function firstNodeId(layout: GraphLayout): string | undefined {
    return layout.nodes[0]?.node.id
}

/** Arrow key names and the direction each one means. */
export const ARROW_DIRECTIONS: Readonly<Record<string, Direction>> = {
    ArrowLeft: 'left',
    ArrowRight: 'right',
    ArrowUp: 'up',
    ArrowDown: 'down',
}
