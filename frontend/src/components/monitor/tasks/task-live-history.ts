import type { MonitorTaskProcess } from '@fullstack-starter/shared'
import { processKey } from './task-model'

export const LIVE_HISTORY_WINDOW_MS = 5 * 60 * 1000
export const LIVE_HISTORY_MAX_SAMPLES = 360

export interface ProcessHistorySample {
    at: number
    cpu: number
    memory: number
}

export interface ProcessLiveHistory {
    windowMs: number
    maxSamples: number
    byProcess: Map<string, ProcessHistorySample[]>
}

export interface SparklineGeometry {
    cpuPath: string
    cpuAreaPath: string
    memPath: string
    memAreaPath: string
    cpuMax: number
    memMax: number
    latestCpu: number
    latestMem: number
    spanMs: number
}

export function createLiveHistory(
    windowMs = LIVE_HISTORY_WINDOW_MS,
    maxSamples = LIVE_HISTORY_MAX_SAMPLES,
): ProcessLiveHistory {
    return {
        windowMs,
        maxSamples,
        byProcess: new Map<string, ProcessHistorySample[]>(),
    }
}

export function clearLiveHistory(history: ProcessLiveHistory): void {
    history.byProcess.clear()
}

function pruneSamples(samples: ProcessHistorySample[], cutoff: number, maxSamples: number): number {
    let drop = 0
    while (drop < samples.length && samples[drop].at < cutoff) drop++
    const remaining = samples.length - drop
    if (remaining > maxSamples) drop += remaining - maxSamples
    if (drop > 0) samples.splice(0, drop)
    return samples.length
}

/**
 * Appends a live snapshot of CPU and memory samples for every listed process into the ring buffer,
 * evicting samples older than `windowMs` and removing process entries with no remaining samples.
 */
export function recordLiveSamples(
    history: ProcessLiveHistory,
    processes: readonly MonitorTaskProcess[],
    at = Date.now(),
): ProcessLiveHistory {
    const cutoff = at - history.windowMs

    for (const item of processes) {
        const key = processKey(item)
        const cpu = Number.isFinite(item.cpu) && item.cpu >= 0 ? item.cpu : 0
        const memory = Number.isFinite(item.memory) && item.memory >= 0 ? item.memory : 0
        const nextSample: ProcessHistorySample = { at, cpu, memory }

        let samples = history.byProcess.get(key)
        if (!samples) {
            samples = [nextSample]
            history.byProcess.set(key, samples)
            continue
        }

        const last = samples[samples.length - 1]
        if (last && at <= last.at) {
            samples[samples.length - 1] = nextSample
        } else {
            samples.push(nextSample)
        }
        pruneSamples(samples, cutoff, history.maxSamples)
    }

    for (const [key, samples] of history.byProcess) {
        if (pruneSamples(samples, cutoff, history.maxSamples) === 0) {
            history.byProcess.delete(key)
        }
    }

    return history
}

export function getProcessLiveSamples(
    history: ProcessLiveHistory,
    key: string | null,
    now?: number,
): ProcessHistorySample[] {
    if (!key) return []
    const samples = history.byProcess.get(key)
    if (!samples?.length) return []
    if (now === undefined) return [...samples]
    const cutoff = now - history.windowMs
    return samples.filter((sample) => sample.at >= cutoff)
}

export function formatHistorySpan(spanMs: number): string {
    const seconds = Math.max(0, Math.round(spanMs / 1000))
    const minutes = Math.floor(seconds / 60)
    const rem = seconds % 60
    if (minutes === 0) return `${rem}s`
    if (rem === 0) return `${minutes}m`
    return `${minutes}m ${rem}s`
}

function buildLineAndArea(
    samples: readonly ProcessHistorySample[],
    pick: (sample: ProcessHistorySample) => number,
    maxVal: number,
    width: number,
    height: number,
): { line: string; area: string } {
    if (samples.length === 0) return { line: '', area: '' }
    const startAt = samples[0].at
    const endAt = samples[samples.length - 1].at
    const span = Math.max(1, endAt - startAt)
    const safeMax = maxVal > 0 ? maxVal : 1
    const padY = 2
    const innerH = Math.max(1, height - padY * 2)

    const points = samples.map((sample) => {
        const x = samples.length === 1 ? width : ((sample.at - startAt) / span) * width
        const y = height - padY - Math.min(1, Math.max(0, pick(sample) / safeMax)) * innerH
        return `${x.toFixed(2)},${y.toFixed(2)}`
    })

    const line = `M ${points.join(' L ')}`
    const firstX = samples.length === 1 ? width : 0
    const lastX = width
    const area = `${line} L ${lastX.toFixed(2)},${height.toFixed(2)} L ${firstX.toFixed(2)},${height.toFixed(2)} Z`
    return { line, area }
}

export function buildSparklineGeometry(
    samples: readonly ProcessHistorySample[],
    width = 240,
    height = 48,
): SparklineGeometry {
    if (samples.length === 0) {
        return {
            cpuPath: '',
            cpuAreaPath: '',
            memPath: '',
            memAreaPath: '',
            cpuMax: 0,
            memMax: 0,
            latestCpu: 0,
            latestMem: 0,
            spanMs: 0,
        }
    }

    let rawCpuMax = 0
    let rawMemMax = 0
    for (const sample of samples) {
        if (sample.cpu > rawCpuMax) rawCpuMax = sample.cpu
        if (sample.memory > rawMemMax) rawMemMax = sample.memory
    }

    const cpuScaleMax = Math.max(10, rawCpuMax * 1.1)
    const memScaleMax = Math.max(1, rawMemMax * 1.1)
    const cpu = buildLineAndArea(samples, (s) => s.cpu, cpuScaleMax, width, height)
    const mem = buildLineAndArea(samples, (s) => s.memory, memScaleMax, width, height)
    const latest = samples[samples.length - 1]

    return {
        cpuPath: cpu.line,
        cpuAreaPath: cpu.area,
        memPath: mem.line,
        memAreaPath: mem.area,
        cpuMax: rawCpuMax,
        memMax: rawMemMax,
        latestCpu: latest.cpu,
        latestMem: latest.memory,
        spanMs: Math.max(0, latest.at - samples[0].at),
    }
}
