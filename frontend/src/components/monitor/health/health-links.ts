/**
 * Navigation of the health card. The card links to the storage view, the battery panel, the thermal readings and
 * the stability tab of the benchmark of the same host, without a router of its own.
 * @module
 */
import { revealPanel } from '../sections/reveal-panel'
import { sensorGroupElementId } from '../data'
import { requestBenchmarkTab } from '../benchmark/benchmark-tab-intent'
import { BENCHMARK_PANEL_ID, POWER_PANEL_ID, type HealthTarget } from './health-model'

/** Name of the query parameter that selects the host. */
const NODE_PARAMETER = 'node'

/** Name of the query parameter that selects the host view. */
const VIEW_PARAMETER = 'view'

/** Host view with the drive details and the SMART readings. */
const STORAGE_VIEW = 'storage'

/**
 * Builds the address of the storage view of a node, keeping the rest of the current address.
 * @param location The current address.
 * @param nodeId Node whose storage view is shown.
 */
export function storageViewAddress(location: Pick<URL, 'pathname' | 'search' | 'hash'>, nodeId: string): string {
    const params = new URLSearchParams(location.search)
    params.set(NODE_PARAMETER, nodeId)
    params.set(VIEW_PARAMETER, STORAGE_VIEW)
    params.delete('workload')
    return `${location.pathname}?${params.toString()}${location.hash}`
}

function openStorageView(nodeId: string): void {
    window.history.pushState(null, '', storageViewAddress(window.location, nodeId))
}

function revealThermals(): void {
    window.setTimeout(() => {
        const element = document.getElementById(sensorGroupElementId('temperature'))
        element?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 0)
}

/**
 * Goes to the place a link of the card points at.
 * @param target Where the details are shown.
 * @param nodeId Node the card belongs to.
 */
export function followHealthLink(target: HealthTarget, nodeId: string): void {
    switch (target) {
        case 'storage':
            openStorageView(nodeId)
            return
        case 'power':
            revealPanel(nodeId, POWER_PANEL_ID)
            return
        case 'thermals':
            revealThermals()
            return
        case 'stability':
            requestBenchmarkTab(nodeId, 'stability')
            revealPanel(nodeId, BENCHMARK_PANEL_ID)
            return
        default: {
            const unreachable: never = target
            throw new Error(`Unknown health link target: ${String(unreachable)}`)
        }
    }
}
