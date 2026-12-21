import {
    BENCHMARK_COOL_DOWN_MS,
    BENCHMARK_DEFAULT_LOAD_SECONDS,
    type BenchmarkLive,
    type BenchmarkRun,
    type MonitorSeries,
} from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'
import { runModeOf } from './benchmark-modes'

/** Where a running load run stands. */
export type LivePhase = 'queued' | 'load' | 'coolDown' | 'finishing' | 'stopping'

/** Elapsed and remaining time of an active load run. */
export type LiveProgress = {
    phase: LivePhase
    phaseLabel: string
    elapsedMs: number
    remainingMs: number | null
    fraction: number | null
    label: string
}

/** One second of the live chart, read from the metric history of the host. */
export type LiveRow = { second: number; temperature: number | null; fanRpm: number | null }

/** The metric keys the live chart reads. */
export type LiveKeys = { temperature: string[]; fan: string[] }

const FAN_SPEED_KEY = /^fan\.\d+\.rpm$/
const TEMPERATURE_PREFIX = 'temperature.'
const SENSOR_LIST_KEY = 'temperature.sensor'
const MAX_LIVE_KEYS = 20

const PHASE_LABELS: Record<LivePhase, string> = {
    queued: 'Waiting for the agent',
    load: 'Load phase',
    coolDown: 'Cool-down',
    finishing: 'Writing the report',
    stopping: 'Stopping',
}

/**
 * Where an active load run stands. The agent reports no progress while it runs, so the phase follows from the time
 * since the run started and the load phase the run was requested with. A run that was asked to stop says so.
 * @param run The queued or running run.
 * @param nowMs The current time.
 * @param live The live record of the run, when the agent publishes one. It tells the cool-down apart when the load
 * ended before its planned time, for example after an automatic stop.
 */
export function liveProgress(run: BenchmarkRun, nowMs: number, live?: BenchmarkLive): LiveProgress {
    const progress = timedProgress(run, nowMs)
    return live?.phase === 'coolDown' && progress.phase === 'load' ? coolingDown(progress) : progress
}

function coolingDown(progress: LiveProgress): LiveProgress {
    return {
        ...progress,
        phase: 'coolDown',
        phaseLabel: PHASE_LABELS.coolDown,
        remainingMs: null,
        label: `${formatDuration(progress.elapsedMs)} elapsed, the load ended early and the machine is cooling down`,
    }
}

function timedProgress(run: BenchmarkRun, nowMs: number): LiveProgress {
    const base = { elapsedMs: 0, remainingMs: null, fraction: null }
    if (run.cancelRequested) {
        const elapsedMs = run.startedAt ? Math.max(0, nowMs - Date.parse(run.startedAt)) : 0
        return {
            ...base,
            elapsedMs,
            phase: 'stopping',
            phaseLabel: PHASE_LABELS.stopping,
            label: 'Stop requested: waiting for the agent to confirm that the load has stopped.',
        }
    }
    if (run.status !== 'running' || !run.startedAt) {
        return {
            ...base,
            phase: 'queued',
            phaseLabel: PHASE_LABELS.queued,
            label: 'Waiting for the agent to pick the run up.',
        }
    }
    const elapsedMs = Math.max(0, nowMs - Date.parse(run.startedAt))
    const loadMs = (run.requestedSettings.durationSeconds ?? BENCHMARK_DEFAULT_LOAD_SECONDS) * 1000
    const coolMs = runModeOf(run) === 'stress' ? BENCHMARK_COOL_DOWN_MS : 0
    const totalMs = loadMs + coolMs
    const fraction = Math.min(1, elapsedMs / totalMs)
    if (elapsedMs < loadMs) {
        const remainingMs = loadMs - elapsedMs
        return {
            phase: 'load',
            phaseLabel: PHASE_LABELS.load,
            elapsedMs,
            remainingMs,
            fraction,
            label: `${formatDuration(elapsedMs)} elapsed, ${formatDuration(remainingMs)} of load left`,
        }
    }
    if (elapsedMs < totalMs) {
        const remainingMs = totalMs - elapsedMs
        return {
            phase: 'coolDown',
            phaseLabel: PHASE_LABELS.coolDown,
            elapsedMs,
            remainingMs,
            fraction,
            label: `${formatDuration(elapsedMs)} elapsed, at most ${formatDuration(remainingMs)} of cool-down left`,
        }
    }
    return {
        phase: 'finishing',
        phaseLabel: PHASE_LABELS.finishing,
        elapsedMs,
        remainingMs: 0,
        fraction: 1,
        label: `${formatDuration(elapsedMs)} elapsed, the agent is writing the report`,
    }
}

/**
 * Picks the temperature and fan speed keys out of the live metrics of a host.
 * @param metrics The metrics of one live sample.
 */
export function liveKeysOf(metrics: readonly { key: string; value: number | null }[]): LiveKeys {
    const readable = metrics.filter((metric) => metric.value !== null)
    return {
        temperature: readable
            .map(({ key }) => key)
            .filter((key) => key.startsWith(TEMPERATURE_PREFIX) && key !== SENSOR_LIST_KEY)
            .slice(0, MAX_LIVE_KEYS),
        fan: readable
            .map(({ key }) => key)
            .filter((key) => FAN_SPEED_KEY.test(key))
            .slice(0, MAX_LIVE_KEYS),
    }
}

/**
 * Lays the metric history of a running run out as rows on the time axis of the run: the hottest temperature and
 * the fastest fan of every moment, in seconds since the run started.
 * @param series The metric history read for the run.
 * @param keys The keys to read.
 * @param startMs The start of the run.
 */
export function liveRows(series: MonitorSeries['series'], keys: LiveKeys, startMs: number): LiveRow[] {
    const moments = new Map<number, { temperature: number | null; fanRpm: number | null }>()
    const add = (names: readonly string[], field: 'temperature' | 'fanRpm') => {
        for (const name of names) {
            for (const point of series[name] ?? []) {
                const at = Date.parse(point.at)
                const entry = moments.get(at) ?? { temperature: null, fanRpm: null }
                const value = point.max
                entry[field] = entry[field] === null ? value : Math.max(entry[field], value)
                moments.set(at, entry)
            }
        }
    }
    add(keys.temperature, 'temperature')
    add(keys.fan, 'fanRpm')
    return [...moments.entries()]
        .filter(([at]) => at >= startMs)
        .sort(([left], [right]) => left - right)
        .map(([at, entry]) => ({ second: Math.round((at - startMs) / 1000), ...entry }))
}
