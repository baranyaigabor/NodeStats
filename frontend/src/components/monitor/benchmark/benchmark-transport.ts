import type {
    BenchmarkComparison,
    BenchmarkHistory,
    BenchmarkRun,
    BenchmarkStartInput,
} from '@fullstack-starter/shared'

/** A host of the account that a comparison may reach into. */
export type BenchmarkPeer = { id: string; name: string }

/**
 * Where a benchmark runs. The panel sees one flow, start, follow, cancel, history and comparison, whichever
 * transport carries it: the server for a paired node, or the desktop shell for the machine the app runs on.
 */
export interface BenchmarkTransport {
    /**
     * Reads the history of the node the transport serves, newest run first.
     * @param signal Cancels the read when the view goes away.
     */
    readHistory(signal?: AbortSignal): Promise<BenchmarkHistory>
    /**
     * Reads the history of another host of the account, to add one of its runs to a comparison.
     * @param nodeId The other host.
     * @param signal Cancels the read when the view goes away.
     */
    readPeerHistory(nodeId: string, signal?: AbortSignal): Promise<BenchmarkHistory>
    /**
     * Starts one run after an explicit request of the user.
     * @param input Run id and settings.
     * @returns The run that began, or `undefined` when the user declined a native confirmation.
     */
    start(input: BenchmarkStartInput): Promise<BenchmarkRun | undefined>
    /**
     * Asks an active run to stop.
     * @param runId The run.
     */
    cancel(runId: string): Promise<BenchmarkRun>
    /**
     * Compares the results of runs.
     * @param runIds The runs to compare.
     * @param signal Cancels the read when the selection changes.
     */
    compare(runIds: readonly string[], signal?: AbortSignal): Promise<BenchmarkComparison>
    /**
     * The other hosts whose runs can join a comparison. The local machine has none.
     * @param signal Cancels the read when the view goes away.
     */
    readPeers(signal?: AbortSignal): Promise<BenchmarkPeer[]>
}
