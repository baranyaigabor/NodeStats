import {
    BenchmarkComparisonSchema,
    BenchmarkHistorySchema,
    BenchmarkRunSchema,
    type BenchmarkComparison,
    type BenchmarkHistory,
    type BenchmarkRun,
    type BenchmarkStartInput,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { desktopPlatform } from '@/lib/native/desktop'
import { monitor } from '../data'
import { createLocalBenchmarkTransport } from './benchmark-local'
import type { BenchmarkPeer, BenchmarkTransport } from './benchmark-transport'

const PeerListSchema = z.object({
    nodes: z.array(z.object({ id: z.uuid(), name: z.string() }).loose()),
})

export type { BenchmarkPeer }

const nodePath = (nodeId: string) => `/nodes/${encodeURIComponent(nodeId)}/benchmarks`

/**
 * Reads the benchmark history of a node, newest run first.
 * @param nodeId The node.
 * @param signal Cancels the read when the view goes away.
 */
export async function readBenchmarkHistory(nodeId: string, signal?: AbortSignal): Promise<BenchmarkHistory> {
    return BenchmarkHistorySchema.parse(await monitor<unknown>(nodePath(nodeId), 'GET', undefined, signal))
}

/**
 * Starts one run. The run id makes a repeated request a no-op on the server.
 * @param nodeId The node.
 * @param input Run id, time budget and settings.
 */
export async function startBenchmark(nodeId: string, input: BenchmarkStartInput): Promise<BenchmarkRun> {
    return BenchmarkRunSchema.parse(await monitor<unknown>(nodePath(nodeId), 'POST', input))
}

/**
 * Asks a queued or running run to stop.
 * @param nodeId The node.
 * @param runId The run.
 */
export async function cancelBenchmark(nodeId: string, runId: string): Promise<BenchmarkRun> {
    return BenchmarkRunSchema.parse(
        await monitor<unknown>(`${nodePath(nodeId)}/${encodeURIComponent(runId)}/cancel`, 'POST'),
    )
}

/**
 * Compares the results of runs of the account, within one node or across nodes.
 * @param runIds The runs to compare.
 * @param signal Cancels the read when the selection changes.
 */
export async function compareBenchmarks(runIds: readonly string[], signal?: AbortSignal): Promise<BenchmarkComparison> {
    const query = new URLSearchParams({ runIds: runIds.join(',') })
    return BenchmarkComparisonSchema.parse(
        await monitor<unknown>(`/benchmarks/compare?${query}`, 'GET', undefined, signal),
    )
}

/**
 * The other hosts of the account, to compare their results with this one.
 * @param nodeId The node that is excluded from the list.
 * @param signal Cancels the read when the view goes away.
 */
export async function readBenchmarkPeers(nodeId: string, signal?: AbortSignal): Promise<BenchmarkPeer[]> {
    const tree = PeerListSchema.parse(await monitor<unknown>('/tree', 'GET', undefined, signal))
    return tree.nodes.filter((node) => node.id !== nodeId).map(({ id, name }) => ({ id, name }))
}

/**
 * The benchmark of a node of the server: every request goes through the server API, which relays it to the agent.
 * @param nodeId The node.
 */
export function serverBenchmarkTransport(nodeId: string): BenchmarkTransport {
    return {
        readHistory: (signal) => readBenchmarkHistory(nodeId, signal),
        readPeerHistory: (peerId, signal) => readBenchmarkHistory(peerId, signal),
        start: (input) => startBenchmark(nodeId, input),
        cancel: (runId) => cancelBenchmark(nodeId, runId),
        compare: (runIds, signal) => compareBenchmarks(runIds, signal),
        readPeers: (signal) => readBenchmarkPeers(nodeId, signal),
    }
}

/**
 * The benchmark of the machine the desktop app runs on. It does not need the server, and signing in does not
 * change it: the local collector and the desktop shell run it, ask the user in a native dialog and keep the
 * history.
 */
export function localBenchmarkTransport(): BenchmarkTransport {
    return createLocalBenchmarkTransport({ platform: desktopPlatform() })
}

/**
 * Chooses how a node is benchmarked: through the desktop shell for the local machine, through the server for
 * every other node.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 */
export function benchmarkTransportFor(nodeId: string, local: boolean): BenchmarkTransport {
    return local ? localBenchmarkTransport() : serverBenchmarkTransport(nodeId)
}
