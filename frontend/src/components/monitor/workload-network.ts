/**
 * Network rates of Docker workloads: what the Network card of a container, a Compose project or the runtime shows, and
 * how the children charts combine receive and send. A rate the agent did not report is unknown and never zero: an agent
 * without the metric, a stopped container and a window without a baseline all read as a dash with the reason.
 * Everything here is pure.
 * @module
 */
import { WORKLOAD_NETWORK_UNIT, workloadNetworkKeys } from '@fullstack-starter/shared'
import type { Reading } from './data'
import type { WorkloadTarget } from './workload-hierarchy'

/** Words a missing rate is explained with when the agent gave no reason of its own. */
export const NETWORK_NOT_REPORTED = 'This agent does not report network rates for this workload.'
export const NETWORK_STALE = 'Waiting for a fresh sample.'

/** Direction a children chart plots. `total` is receive plus send. */
export type NetworkDirection = 'total' | 'rx' | 'tx'

/** Directions in the order the chart offers them, with their wording. */
export const NETWORK_DIRECTIONS: readonly { readonly key: NetworkDirection; readonly label: string }[] = [
    { key: 'total', label: 'Total' },
    { key: 'rx', label: 'Receive' },
    { key: 'tx', label: 'Send' },
]

/** What the Network card of a workload page shows. */
export interface WorkloadNetworkView {
    readonly rx: Reading
    readonly tx: Reading
    /** Containers with a rate and containers expected, on a rollup that knows both. */
    readonly coverage?: { readonly represented: number; readonly expected: number }
    /** Explains a rollup that is missing members, or the reason of a missing rate. */
    readonly note?: string
}

type NetworkKey = 'rx' | 'tx'

function missing(key: string, direction: NetworkKey, reason: string): Reading {
    return {
        key,
        label: direction === 'rx' ? 'Network receive' : 'Network send',
        group: 'network',
        unit: WORKLOAD_NETWORK_UNIT,
        value: null,
        reason,
    } satisfies Reading
}

function sumOfMembers(
    readings: ReadonlyMap<string, Reading>,
    members: readonly WorkloadTarget[],
    direction: NetworkKey,
    key: string,
): { reading: Reading; represented: number; expected: number } {
    const running = members.filter(({ running }) => running)
    let total = 0
    let represented = 0
    for (const member of running) {
        const value = readings.get(workloadNetworkKeys(member.id)[direction])?.value
        if (value == null) continue
        total += value
        represented += 1
    }
    const label = direction === 'rx' ? 'Network receive' : 'Network send'
    if (represented === 0) {
        return { reading: missing(key, direction, NETWORK_NOT_REPORTED), represented, expected: running.length }
    }
    return {
        reading: { key, label, group: 'network', unit: WORKLOAD_NETWORK_UNIT, value: total, scope: 'Running members' },
        represented,
        expected: running.length,
    }
}

/**
 * Builds the Network card of a workload page.
 * @param readings Live readings of the node by key.
 * @param item The workload of the page.
 * @param current Whether the readings are a current observation.
 * @returns The view, or `undefined` for a workload without network rates, which is everything but Docker.
 */
export function workloadNetwork(
    readings: ReadonlyMap<string, Reading>,
    item: WorkloadTarget,
    current: boolean,
): WorkloadNetworkView | undefined {
    if (item.kind !== 'docker') return undefined
    const keys = workloadNetworkKeys(item.id)
    const reported = { rx: readings.get(keys.rx), tx: readings.get(keys.tx) }
    const own = reported.rx !== undefined || reported.tx !== undefined
    let fallback: { rx: Reading; tx: Reading; represented: number; expected: number } | undefined
    if (!own && item.members?.length) {
        const rx = sumOfMembers(readings, item.members, 'rx', keys.rx)
        const tx = sumOfMembers(readings, item.members, 'tx', keys.tx)
        fallback = { rx: rx.reading, tx: tx.reading, represented: rx.represented, expected: rx.expected }
    }
    const pick = (direction: NetworkKey): Reading => {
        const reading =
            reported[direction] ?? fallback?.[direction] ?? missing(keys[direction], direction, NETWORK_NOT_REPORTED)
        return current ? reading : { ...reading, value: null, reason: NETWORK_STALE }
    }
    const represented = readings.get(keys.coverageRepresented)?.value
    const expected = readings.get(keys.coverageExpected)?.value
    const coverage =
        represented != null && expected != null
            ? { represented, expected }
            : fallback && fallback.expected > 0
              ? { represented: fallback.represented, expected: fallback.expected }
              : undefined
    const view = { rx: pick('rx'), tx: pick('tx') }
    const note =
        coverage && coverage.represented < coverage.expected
            ? `${coverage.represented} of ${coverage.expected} running containers report a rate`
            : (view.rx.reason ?? view.tx.reason)
    return { ...view, ...(coverage ? { coverage } : {}), ...(note ? { note } : {}) }
}

/**
 * Wording of the value line of the Network card. A rate that is unknown reads as a dash, never as zero.
 * @param rx Receive rate, `null` or `undefined` when unknown.
 * @param tx Send rate, `null` or `undefined` when unknown.
 * @param format Writes a rate, such as `fmt(value, 'B/s')`.
 */
export function describeNetworkCard(
    rx: number | null | undefined,
    tx: number | null | undefined,
    format: (value: number | null | undefined) => string,
): string {
    return `↓ ${format(rx)} · ↑ ${format(tx)}`
}

/**
 * The metric keys a children chart reads for one child.
 * @param childId Id of the child workload.
 */
export function childNetworkKeys(childId: string): readonly [string, string] {
    const keys = workloadNetworkKeys(childId)
    return [keys.rx, keys.tx]
}

/**
 * Combines the receive and send rate of a child for the direction a chart plots. The total needs both rates, because a
 * missing one would make the sum look smaller than it is.
 * @param direction Direction of the chart.
 * @param rx Receive rate, `null` or `undefined` when unknown.
 * @param tx Send rate, `null` or `undefined` when unknown.
 * @returns The value to plot, or `null` for a gap.
 */
export function combineNetwork(
    direction: NetworkDirection,
    rx: number | null | undefined,
    tx: number | null | undefined,
): number | null {
    const known = (value: number | null | undefined): value is number =>
        typeof value === 'number' && Number.isFinite(value)
    switch (direction) {
        case 'rx':
            return known(rx) ? rx : null
        case 'tx':
            return known(tx) ? tx : null
        case 'total':
            return known(rx) && known(tx) ? rx + tx : null
        default: {
            const unreachable: never = direction
            return unreachable
        }
    }
}
