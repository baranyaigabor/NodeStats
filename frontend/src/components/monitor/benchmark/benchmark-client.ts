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
import { monitor } from '../data'

const PeerListSchema = z.object({
    nodes: z.array(z.object({ id: z.uuid(), name: z.string() }).loose()),
})

/** A host of the account that a comparison may reach into. */
export type BenchmarkPeer = { id: string; name: string }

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
