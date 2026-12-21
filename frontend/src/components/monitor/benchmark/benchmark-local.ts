import {
    BenchmarkRequestSettingsSchema,
    BenchmarkRunReportSchema,
    BenchmarkRunSchema,
    compareBenchmarkRuns,
    type BenchmarkComparison,
    type BenchmarkHistory,
    type BenchmarkRun,
    type BenchmarkStartInput,
} from '@fullstack-starter/shared'
import type { LocalBenchmarkRunRecord } from '@/lib/native/desktop'
import type { BenchmarkPeer, BenchmarkTransport } from './benchmark-transport'

/** Id the app gives the local machine in the runs it shows, which are not runs of a server node. */
export const LOCAL_BENCHMARK_NODE_ID = '00000000-0000-4000-8000-000000000001'

/** Display name of the local machine in a comparison. */
export const LOCAL_BENCHMARK_NODE_NAME = 'This machine'

/** Words shown when the desktop shell predates the local benchmark. */
export const LOCAL_BENCHMARK_UNSUPPORTED =
    'This version of the desktop app cannot run a benchmark on this machine. Update the app.'

/** What the local transport needs of the desktop shell. */
export interface LocalBenchmarkPlatform {
    localBenchmarkRuns?(): Promise<LocalBenchmarkRunRecord[]>
    localBenchmarkStart?(input: {
        settings?: Record<string, unknown>
    }): Promise<{ status: 'started'; run: LocalBenchmarkRunRecord } | { status: 'declined' }>
    localBenchmarkCancel?(runId: string): Promise<LocalBenchmarkRunRecord>
}

/** What the local transport reads of the world around it. */
export interface LocalBenchmarkSources {
    /** The desktop shell, `undefined` in a browser. */
    platform: LocalBenchmarkPlatform | undefined
}

/**
 * Completes a run record of the desktop shell into the run the panel shows. A report or setting the shared
 * contract does not accept is left out instead of failing the whole history, and the run then reads as a run
 * without numbers.
 * @param record The run as the desktop shell recorded it.
 */
export function localRunOf(record: LocalBenchmarkRunRecord): BenchmarkRun {
    const report = BenchmarkRunReportSchema.safeParse(record.report)
    const requested = BenchmarkRequestSettingsSchema.safeParse(record.settings)
    return BenchmarkRunSchema.parse({
        id: record.id,
        nodeId: LOCAL_BENCHMARK_NODE_ID,
        status: record.status,
        testVersion: report.success ? report.data.testVersion : null,
        requestedSettings: requested.success ? requested.data : {},
        maxDurationMs: record.maxDurationMs,
        cancelRequested: record.cancelRequested,
        failure: record.failure,
        report: report.success ? report.data : null,
        createdAt: record.createdAt,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt,
        leaseUntil: null,
    })
}

/**
 * The benchmark of the machine the desktop app runs on. The runs come from the desktop shell, which asks the user
 * in a native dialog before it starts one, allows one at a time and keeps the history. A comparison is computed
 * from the kept runs with the same function the server uses.
 * @param sources The desktop shell.
 */
export function createLocalBenchmarkTransport({ platform }: LocalBenchmarkSources): BenchmarkTransport {
    async function readRuns(): Promise<BenchmarkRun[]> {
        if (!platform?.localBenchmarkRuns) throw new Error(LOCAL_BENCHMARK_UNSUPPORTED)
        return (await platform.localBenchmarkRuns()).map(localRunOf)
    }

    return {
        async readHistory(): Promise<BenchmarkHistory> {
            return { runs: await readRuns() }
        },
        async readPeerHistory(): Promise<BenchmarkHistory> {
            return { runs: [] }
        },
        async start(input: BenchmarkStartInput): Promise<BenchmarkRun | undefined> {
            if (!platform?.localBenchmarkStart) throw new Error(LOCAL_BENCHMARK_UNSUPPORTED)
            const answer = await platform.localBenchmarkStart(
                input.settings === undefined ? {} : { settings: { ...input.settings } },
            )
            return answer.status === 'started' ? localRunOf(answer.run) : undefined
        },
        async cancel(runId: string): Promise<BenchmarkRun> {
            if (!platform?.localBenchmarkCancel) throw new Error(LOCAL_BENCHMARK_UNSUPPORTED)
            return localRunOf(await platform.localBenchmarkCancel(runId))
        },
        async compare(runIds: readonly string[]): Promise<BenchmarkComparison> {
            const runs = await readRuns()
            const chosen = runIds.flatMap((id) => runs.filter((run) => run.id === id))
            return compareBenchmarkRuns(chosen.map((run) => ({ ...run, nodeName: LOCAL_BENCHMARK_NODE_NAME })))
        },
        async readPeers(): Promise<BenchmarkPeer[]> {
            return []
        },
    }
}
