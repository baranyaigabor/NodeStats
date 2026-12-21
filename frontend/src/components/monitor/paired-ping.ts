/**
 * Ping in the local view. The local collector has no server to measure against, but the collector paired with the
 * account on the same machine does, so its reading is shown beside the local ones while such a node exists. Without
 * a paired node the ping stays hidden. Everything here is pure.
 * @module
 */
import type { Reading } from './data'

/** Key of the ping reading. */
export const PING_KEY = 'network.ping'

/**
 * Picks the ping reading out of the readings of the paired node.
 * @param readings Readings of the live sample of the paired node.
 */
export function pingOf(readings: readonly Reading[] | undefined): Reading | undefined {
    return readings?.find(({ key }) => key === PING_KEY)
}

/**
 * Readings of the view with the ping in the right place: a local view drops a ping of its own and shows the one of
 * the paired node, a server view keeps what it got.
 * @param readings Readings of the shown sample.
 * @param local Whether the view is the local machine.
 * @param pairedPing Ping of the paired node, when the view has one.
 */
export function readingsWithPing(
    readings: readonly Reading[],
    local: boolean,
    pairedPing: Reading | undefined,
): Reading[] {
    if (!local) return [...readings]
    const withoutPing = readings.filter(({ key }) => key !== PING_KEY)
    return pairedPing ? [...withoutPing, pairedPing] : withoutPing
}

/**
 * Whether the ping is shown in a view.
 * @param local Whether the view is the local machine.
 * @param hasPairedNode Whether an account node is paired with the machine.
 */
export function showsPing(local: boolean, hasPairedNode: boolean): boolean {
    return !local || hasPairedNode
}
