import {
    BENCHMARK_STABILITY_TEST_VERSION,
    BENCHMARK_STRESS_TEST_VERSION,
    benchmarkModeOf,
    type BenchmarkMode,
    type BenchmarkRun,
} from '@fullstack-starter/shared'

/** The runs of a history, grouped by the kind of test. The groups are never mixed in a trend or a comparison. */
export type RunsByMode = Record<BenchmarkMode, BenchmarkRun[]>

/** The tabs of the benchmark panel, one per kind of test. */
export type BenchmarkTab = BenchmarkMode

/** The tabs in the order the panel shows them. */
export const BENCHMARK_TABS: readonly BenchmarkTab[] = ['standard', 'stress', 'stability']

const TAB_LABELS: Record<BenchmarkTab, string> = {
    standard: 'Benchmark',
    stress: 'Stress',
    stability: 'Stability',
}

/**
 * The word on the tab of a kind of test.
 * @param tab The tab.
 */
export function tabLabel(tab: BenchmarkTab): string {
    return TAB_LABELS[tab]
}

/**
 * Tells which kind of test a run was. The report of a finished run is the best evidence, then the version line of
 * the test and last the settings the run was requested with, so a queued run and a run without numbers still land
 * in the right group.
 * @param run The run.
 * @returns The mode of the run, `standard` when nothing says otherwise.
 */
export function runModeOf(run: BenchmarkRun): BenchmarkMode {
    const report = run.report
    if (report?.settings.mode) return report.settings.mode
    if (report?.stress) return 'stress'
    if (report?.stability) return 'stability'
    if (run.testVersion === BENCHMARK_STRESS_TEST_VERSION) return 'stress'
    if (run.testVersion === BENCHMARK_STABILITY_TEST_VERSION) return 'stability'
    return benchmarkModeOf(run.requestedSettings)
}

/**
 * Whether a run holds a sustained load, which is the case for the stress and the stability mode.
 * @param run The run.
 */
export function isLoadRun(run: BenchmarkRun): boolean {
    return runModeOf(run) !== 'standard'
}

/**
 * Sorts a history into the standard, stress and stability runs, keeping the order of the history inside each group.
 * @param runs The history, newest first.
 */
export function partitionRuns(runs: readonly BenchmarkRun[]): RunsByMode {
    const groups: RunsByMode = { standard: [], stress: [], stability: [] }
    for (const run of runs) groups[runModeOf(run)].push(run)
    return groups
}
