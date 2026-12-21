import {
    BENCHMARK_COOL_DOWN_MS,
    BENCHMARK_MIN_REST_MS,
    BENCHMARK_WORKLOADS,
    benchmarkBudgetMs,
    type BenchmarkMode,
    type BenchmarkRequestSettings,
    type BenchmarkWorkload,
} from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'

/** The two kinds of test that hold a sustained load. */
export type LoadMode = Exclude<BenchmarkMode, 'standard'>

/** Everything the user picks in the start dialog of a stress or stability run. */
export type LoadChoice = {
    mode: LoadMode
    durationSeconds: number
    workloads: BenchmarkWorkload[]
    verifyResults: boolean
    allowOnBattery: boolean
}

/** The lengths of a stress run the dialog offers, in minutes. */
export const STRESS_DURATION_MINUTES = [5, 15, 30] as const

/** The length of the load phase of a stability run, in seconds. */
export const STABILITY_DURATION_SECONDS = 300

/** The workloads each mode offers as a checkbox, in the order the dialog shows them. */
export const WORKLOAD_OPTIONS: Record<LoadMode, readonly BenchmarkWorkload[]> = {
    stress: ['cpu', 'memory', 'disk', 'combined'],
    stability: ['cpu', 'memory', 'disk'],
}

const DEFAULT_WORKLOADS: Record<LoadMode, readonly BenchmarkWorkload[]> = {
    stress: ['combined'],
    stability: ['cpu', 'memory', 'disk'],
}

const WORKLOAD_LABELS: Record<BenchmarkWorkload, string> = {
    cpu: 'CPU',
    memory: 'Memory',
    disk: 'Disk',
    combined: 'Combined (CPU and memory)',
}

const WORKLOAD_LOADS: Record<BenchmarkWorkload, string> = {
    cpu: 'CPU: every worker thread keeps a processor core fully busy with arithmetic.',
    memory: 'Memory: a buffer is written and read again and again at full speed.',
    disk: 'Disk: a scratch file is written and read back in a loop, then removed.',
    combined: 'Combined: CPU and memory together, the realistic worst case for heat.',
}

const SAFETY_RULES: readonly string[] = [
    'It stops by itself when a processor or SoC sensor reaches 95 °C (or 5 °C under its critical value), macOS reports the critical thermal state, Windows holds the processor under 40% of its speed for 30 seconds, the machine switches to battery power, memory or disk space runs low, or the control channel to the server is lost.',
    `One logical core stays free, the workers run at the lowest priority, and the machine rests for ${formatDuration(BENCHMARK_MIN_REST_MS)} before the next stress or stability run.`,
    'A start on battery power is refused unless you allow it below.',
]

const STOP_STATEMENT =
    'Stop ends the load within a few seconds and keeps what was measured until then. The scratch files are removed.'

const HEAT_STATEMENT = 'The machine runs hot and its fans get loud. Other workloads on it slow down while it runs.'

const REMOTE_STATEMENT =
    'The load runs on that machine, not on this one. Do not start it on a host that serves production traffic.'

const MEMORY_STATEMENT =
    'It exercises only the memory the operating system gives to the agent, not all installed RAM. Use memtest86 for a full memory test.'

/**
 * The word for a workload checkbox.
 * @param workload The workload.
 */
export function workloadLabel(workload: BenchmarkWorkload): string {
    return WORKLOAD_LABELS[workload]
}

/**
 * The choice a dialog starts with: the defaults of the agent, the shortest stress length, and no override of the
 * battery refusal.
 * @param mode The kind of test.
 */
export function defaultLoadChoice(mode: LoadMode): LoadChoice {
    return {
        mode,
        durationSeconds: mode === 'stress' ? STRESS_DURATION_MINUTES[0] * 60 : STABILITY_DURATION_SECONDS,
        workloads: [...DEFAULT_WORKLOADS[mode]],
        verifyResults: mode === 'stability',
        allowOnBattery: false,
    }
}

/**
 * Switches a workload on or off. `combined` already is the CPU and the memory together, so switching it on drops
 * the two single workloads and switching either of them on drops `combined`. The result keeps the order of the
 * checkboxes.
 * @param mode The kind of test, which decides the offered workloads.
 * @param current The selected workloads.
 * @param workload The workload that was clicked.
 */
export function toggleWorkload(
    mode: LoadMode,
    current: readonly BenchmarkWorkload[],
    workload: BenchmarkWorkload,
): BenchmarkWorkload[] {
    const selected = new Set(current)
    if (!WORKLOAD_OPTIONS[mode].includes(workload)) {
        return BENCHMARK_WORKLOADS.filter((entry) => WORKLOAD_OPTIONS[mode].includes(entry) && selected.has(entry))
    }
    if (selected.has(workload)) {
        selected.delete(workload)
    } else {
        selected.add(workload)
        if (workload === 'combined') {
            selected.delete('cpu')
            selected.delete('memory')
        } else if (workload === 'cpu' || workload === 'memory') {
            selected.delete('combined')
        }
    }
    return BENCHMARK_WORKLOADS.filter((entry) => WORKLOAD_OPTIONS[mode].includes(entry) && selected.has(entry))
}

/**
 * Turns the choice of the dialog into the settings of the start request. A stability run always verifies its
 * results, a stress run only when the box is ticked, and the battery override is sent only when it is on.
 * @param choice What the user picked.
 */
export function loadRequestSettings(choice: LoadChoice): BenchmarkRequestSettings {
    return {
        mode: choice.mode,
        durationSeconds: choice.durationSeconds,
        workloads: [...choice.workloads],
        ...(choice.mode === 'stability' || choice.verifyResults ? { verifyResults: true } : {}),
        ...(choice.allowOnBattery ? { allowOnBattery: true } : {}),
    }
}

/**
 * The longest a run of this choice can take, with the cool-down of a stress run and the time to start and report.
 * @param choice What the user picked.
 */
export function longestRunMs(choice: LoadChoice): number {
    return benchmarkBudgetMs({ mode: choice.mode, durationSeconds: choice.durationSeconds })
}

/**
 * The load phase and the cool-down of a choice in words, for example `15 min of load and up to 5 min of cool-down`.
 * @param choice What the user picked.
 */
export function phaseSummary(choice: LoadChoice): string {
    const load = formatDuration(choice.durationSeconds * 1000)
    if (choice.mode === 'stability') return `${load} of load and checking`
    return `${load} of load and up to ${formatDuration(BENCHMARK_COOL_DOWN_MS)} of cool-down`
}

/**
 * The lines the start dialog states before a load run begins: the longest duration with the cool-down, the load,
 * the heat and noise, the safety stops and what Stop does.
 * @param nodeName Display name of the host.
 * @param choice What the user picked.
 * @param local Whether the host is the machine the app runs on.
 */
export function loadStartStatement(nodeName: string, choice: LoadChoice, local: boolean): string[] {
    const kind = choice.mode === 'stress' ? 'stress test' : 'stability check'
    const verifies = choice.mode === 'stability' || choice.verifyResults
    return [
        `This starts a ${kind} on ${nodeName}: ${phaseSummary(choice)}. It can take up to ${formatDuration(longestRunMs(choice))} in total.`,
        ...choice.workloads.map((workload) => WORKLOAD_LOADS[workload]),
        HEAT_STATEMENT,
        ...(verifies ? [MEMORY_STATEMENT] : []),
        ...SAFETY_RULES,
        STOP_STATEMENT,
        ...(local ? [] : [REMOTE_STATEMENT]),
    ]
}

/**
 * The summary shown next to the start button of a tab, before any dialog opens.
 * @param mode The kind of test.
 */
export function safetySummary(mode: LoadMode): string[] {
    const lead =
        mode === 'stress'
            ? 'Holds a full load for 5, 15 or 30 minutes and shows how speed, temperature and fans behave over time.'
            : 'Runs for about 5 minutes and checks that the processor, the memory and the disk compute and store correctly under load.'
    return [lead, ...SAFETY_RULES]
}
