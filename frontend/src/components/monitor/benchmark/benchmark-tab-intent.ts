import type { BenchmarkTab } from './benchmark-modes'

/** Name of the window event that asks an open benchmark panel to switch its tab. */
export const BENCHMARK_TAB_EVENT = 'nodestats:benchmark-tab'

type TabRequest = { nodeId: string; tab: BenchmarkTab }

const pending = new Map<string, BenchmarkTab>()

/**
 * Asks the benchmark panel of a host to show a tab, for a link from another panel. The panel loads on demand and may
 * not exist yet, so the request is also kept until the panel takes it when it mounts.
 * @param nodeId The host.
 * @param tab The tab to show.
 */
export function requestBenchmarkTab(nodeId: string, tab: BenchmarkTab): void {
    pending.set(nodeId, tab)
    window.dispatchEvent(new CustomEvent<TabRequest>(BENCHMARK_TAB_EVENT, { detail: { nodeId, tab } }))
}

/**
 * Takes the tab a link asked for before the panel existed, once.
 * @param nodeId The host.
 * @returns The requested tab, or `undefined` when none waits.
 */
export function takeBenchmarkTab(nodeId: string): BenchmarkTab | undefined {
    const tab = pending.get(nodeId)
    pending.delete(nodeId)
    return tab
}

/**
 * Listens for tab requests of one host while the panel is open. A request the panel handles is no longer pending.
 * @param nodeId The host.
 * @param onTab Called with the requested tab.
 * @returns Stops listening.
 */
export function subscribeBenchmarkTab(nodeId: string, onTab: (tab: BenchmarkTab) => void): () => void {
    const listener = (event: Event) => {
        const request = (event as CustomEvent<TabRequest>).detail
        if (request.nodeId !== nodeId) return
        pending.delete(nodeId)
        onTab(request.tab)
    }
    window.addEventListener(BENCHMARK_TAB_EVENT, listener)
    return () => window.removeEventListener(BENCHMARK_TAB_EVENT, listener)
}
