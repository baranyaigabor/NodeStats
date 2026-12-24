/**
 * Pure, zero-dependency minute aggregation for `processSample` history.
 *
 * Shared by both the backend PostgreSQL sink/API (`@fullstack-starter/shared`)
 * and the desktop SQLite store (`desktop/src/process-history.cjs`).
 *
 * Privacy invariant (Decision D4): aggregated rows never retain command lines,
 * executable paths, PIDs, or user names.
 */

export const PROCESS_HISTORY_MINUTE_MS = 60_000
export const PROCESS_HISTORY_MAX_ENTRIES = 40
export const PROCESS_HISTORY_DEFAULT_DAYS = 7
export const PROCESS_HISTORY_MIN_DAYS = 1
export const PROCESS_HISTORY_MAX_DAYS = 30
export const PROCESS_HISTORY_DEFAULT_LIMIT = 40
export const PROCESS_HISTORY_MAX_LIMIT = 200
export const PROCESS_HISTORY_NAME_MAX_LEN = 120

export const PROCESS_SAMPLE_SELECTION = {
    cpu: 25,
    memory: 15,
    disk: 10,
    network: 10,
} as const

export interface ProcessSampleInput {
    name?: string | null
    appName?: string | null
    cpu?: number | null
    memory?: number | null
    diskRead?: number | null
    diskWritten?: number | null
    networkReceivedPerSec?: number | null
    networkSentPerSec?: number | null
}

export interface ProcessHistoryRow {
    name: string
    cpuAvg: number
    cpuPeak: number
    memoryPeak: number
    diskBytes: number
    networkBytes: number
    maxProcesses: number
    seenSamples: number
}

export interface ProcessHistoryBucketInput {
    bucketStartMs: number
    sampleCount: number
    rows: ProcessHistoryRow[]
}

export interface ProcessHistoryBucket {
    bucketStartMs: number
    sampleCount: number
    rows: ProcessHistoryRow[]
}

export interface ProcessHistorySummaryEntry {
    name: string
    cpuAvg: number
    cpuPeak: number
    memoryPeak: number
    diskBytes: number
    networkBytes: number
    maxProcesses: number
    seenSamples: number
    totalSamples: number
    minutesSeen: number
}

export interface ProcessHistorySeriesPoint {
    at: string
    bucketStartMs: number
    sampleCount: number
    present: boolean
    cpuAvg: number | null
    cpuPeak: number | null
    memoryPeak: number | null
    diskBytes: number | null
    networkBytes: number | null
    maxProcesses: number | null
    seenSamples: number | null
}

export interface ProcessHistorySummaryOptions {
    fromMs: number
    toMs: number
    name?: string
    limit?: number
}

export interface ProcessHistorySummary {
    from: string
    to: string
    totalSamples: number
    bucketCount: number
    selection: { cpu: number; memory: number; disk: number; network: number }
    entries: ProcessHistorySummaryEntry[]
    selectedName?: string
    selectedEntry?: ProcessHistorySummaryEntry | null
    series?: ProcessHistorySeriesPoint[]
}

function finiteNonNegative(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function nonNegativeInt(value: unknown): number {
    return Math.round(finiteNonNegative(value))
}

function round2(value: number): number {
    return Math.round(value * 100) / 100
}

export function processHistoryBucketStartMs(timestampMs: number): number {
    return Math.floor(timestampMs / PROCESS_HISTORY_MINUTE_MS) * PROCESS_HISTORY_MINUTE_MS
}

export function processGroupName(process: ProcessSampleInput): string | null {
    const app = typeof process.appName === 'string' ? process.appName.trim() : ''
    const raw = app || (typeof process.name === 'string' ? process.name.trim() : '')
    if (!raw) return null
    return raw.length > PROCESS_HISTORY_NAME_MAX_LEN ? raw.slice(0, PROCESS_HISTORY_NAME_MAX_LEN) : raw
}

/** Ensures a row carries only the eight allowed aggregate fields (no command line, path, PID, or user). */
export function sanitizeProcessHistoryRow(
    row: Partial<ProcessHistoryRow> | null | undefined,
): ProcessHistoryRow | null {
    if (!row || typeof row.name !== 'string') return null
    const name = row.name.trim()
    if (!name) return null
    const seenSamples = Math.max(1, nonNegativeInt(row.seenSamples))
    const cpuAvg = round2(finiteNonNegative(row.cpuAvg))
    const cpuPeak = round2(Math.max(cpuAvg, finiteNonNegative(row.cpuPeak)))
    return {
        name: name.length > PROCESS_HISTORY_NAME_MAX_LEN ? name.slice(0, PROCESS_HISTORY_NAME_MAX_LEN) : name,
        cpuAvg,
        cpuPeak,
        memoryPeak: nonNegativeInt(row.memoryPeak),
        diskBytes: nonNegativeInt(row.diskBytes),
        networkBytes: nonNegativeInt(row.networkBytes),
        maxProcesses: Math.max(1, nonNegativeInt(row.maxProcesses)),
        seenSamples,
    }
}

function compareDisplayOrder(a: ProcessHistoryRow, b: ProcessHistoryRow): number {
    if (b.cpuAvg !== a.cpuAvg) return b.cpuAvg - a.cpuAvg
    if (b.memoryPeak !== a.memoryPeak) return b.memoryPeak - a.memoryPeak
    if (b.diskBytes !== a.diskBytes) return b.diskBytes - a.diskBytes
    if (b.networkBytes !== a.networkBytes) return b.networkBytes - a.networkBytes
    return a.name.localeCompare(b.name)
}

function trimBucketRows(rows: ProcessHistoryRow[], maxEntries: number): ProcessHistoryRow[] {
    if (rows.length <= maxEntries) return [...rows].sort(compareDisplayOrder)

    const byCpu = [...rows].sort((a, b) => b.cpuPeak - a.cpuPeak || b.cpuAvg - a.cpuAvg || a.name.localeCompare(b.name))
    const byMemory = [...rows].sort((a, b) => b.memoryPeak - a.memoryPeak || a.name.localeCompare(b.name))
    const byDisk = [...rows].sort((a, b) => b.diskBytes - a.diskBytes || a.name.localeCompare(b.name))
    const byNetwork = [...rows].sort((a, b) => b.networkBytes - a.networkBytes || a.name.localeCompare(b.name))
    const lists = [byCpu, byMemory, byDisk, byNetwork]

    const chosen = new Map<string, ProcessHistoryRow>()
    let index = 0
    while (chosen.size < maxEntries) {
        let added = false
        for (const list of lists) {
            if (chosen.size >= maxEntries) break
            const candidate = list[index]
            if (!candidate) continue
            if (!chosen.has(candidate.name)) {
                chosen.set(candidate.name, candidate)
                added = true
            }
        }
        if (!added) {
            // Advance past duplicates while any list still has unread entries.
            const maxLen = Math.max(...lists.map((list) => list.length))
            if (index >= maxLen) break
        }
        index += 1
    }

    return [...chosen.values()].sort(compareDisplayOrder)
}

interface GroupedSample {
    name: string
    cpu: number
    memory: number
    diskBytes: number
    networkBytes: number
    processCount: number
}

function groupSampleProcesses(processes: readonly ProcessSampleInput[]): Map<string, GroupedSample> {
    const groups = new Map<string, GroupedSample>()
    for (const proc of processes) {
        if (!proc || typeof proc !== 'object') continue
        const name = processGroupName(proc)
        if (!name) continue
        const existing = groups.get(name)
        const cpu = finiteNonNegative(proc.cpu)
        const memory = finiteNonNegative(proc.memory)
        const diskBytes = finiteNonNegative(proc.diskRead) + finiteNonNegative(proc.diskWritten)
        const networkBytes = finiteNonNegative(proc.networkReceivedPerSec) + finiteNonNegative(proc.networkSentPerSec)
        if (existing) {
            existing.cpu += cpu
            existing.memory += memory
            existing.diskBytes += diskBytes
            existing.networkBytes += networkBytes
            existing.processCount += 1
        } else {
            groups.set(name, { name, cpu, memory, diskBytes, networkBytes, processCount: 1 })
        }
    }
    return groups
}

/**
 * Merges one `processSample` snapshot into a UTC minute bucket.
 *
 * Averages (`cpuAvg`) are computed strictly over `seenSamples` (the number of samples in which
 * the process or app appeared), never diluted by samples where it was absent.
 */
export function mergeProcessSampleIntoBucket(
    bucketStartMs: number,
    existing: { sampleCount: number; rows: readonly Partial<ProcessHistoryRow>[] } | null | undefined,
    processes: readonly ProcessSampleInput[],
    maxEntries: number = PROCESS_HISTORY_MAX_ENTRIES,
): ProcessHistoryBucket {
    const alignedStart = processHistoryBucketStartMs(bucketStartMs)
    const sampleCount = Math.max(0, nonNegativeInt(existing?.sampleCount)) + 1
    const byName = new Map<string, ProcessHistoryRow>()

    if (existing?.rows) {
        for (const rawRow of existing.rows) {
            const clean = sanitizeProcessHistoryRow(rawRow)
            if (clean) byName.set(clean.name, clean)
        }
    }

    const grouped = groupSampleProcesses(processes)
    for (const group of grouped.values()) {
        const previous = byName.get(group.name)
        if (previous) {
            const seenSamples = previous.seenSamples + 1
            const cpuAvg = round2((previous.cpuAvg * previous.seenSamples + group.cpu) / seenSamples)
            const cpuPeak = round2(Math.max(previous.cpuPeak, group.cpu))
            byName.set(group.name, {
                name: group.name,
                cpuAvg,
                cpuPeak,
                memoryPeak: Math.max(previous.memoryPeak, nonNegativeInt(group.memory)),
                diskBytes: nonNegativeInt(previous.diskBytes + group.diskBytes),
                networkBytes: nonNegativeInt(previous.networkBytes + group.networkBytes),
                maxProcesses: Math.max(previous.maxProcesses, group.processCount),
                seenSamples,
            })
        } else {
            const cpu = round2(group.cpu)
            byName.set(group.name, {
                name: group.name,
                cpuAvg: cpu,
                cpuPeak: cpu,
                memoryPeak: nonNegativeInt(group.memory),
                diskBytes: nonNegativeInt(group.diskBytes),
                networkBytes: nonNegativeInt(group.networkBytes),
                maxProcesses: Math.max(1, group.processCount),
                seenSamples: 1,
            })
        }
    }

    const cap = Math.max(1, Math.min(PROCESS_HISTORY_MAX_ENTRIES, Math.floor(maxEntries)))
    return {
        bucketStartMs: alignedStart,
        sampleCount,
        rows: trimBucketRows([...byName.values()], cap),
    }
}

interface AggregateState {
    name: string
    cpuWeightedSum: number
    cpuPeak: number
    memoryPeak: number
    diskBytes: number
    networkBytes: number
    maxProcesses: number
    seenSamples: number
    minutesSeen: number
}

function finalizeEntry(state: AggregateState, totalSamples: number): ProcessHistorySummaryEntry {
    return {
        name: state.name,
        cpuAvg: round2(state.seenSamples > 0 ? state.cpuWeightedSum / state.seenSamples : 0),
        cpuPeak: round2(state.cpuPeak),
        memoryPeak: nonNegativeInt(state.memoryPeak),
        diskBytes: nonNegativeInt(state.diskBytes),
        networkBytes: nonNegativeInt(state.networkBytes),
        maxProcesses: Math.max(1, state.maxProcesses),
        seenSamples: state.seenSamples,
        totalSamples,
        minutesSeen: state.minutesSeen,
    }
}

/**
 * Aggregates minute buckets over `[fromMs, toMs]` into top processes and an optional
 * per-minute time series for a single process/app name.
 *
 * Missing minutes in `series` carry `present: false` and `null` metrics — never `0` — so callers
 * distinguish "not among the busiest" from an idle process.
 */
export function summarizeProcessHistoryBuckets(
    buckets: readonly ProcessHistoryBucketInput[],
    options: ProcessHistorySummaryOptions,
): ProcessHistorySummary {
    const limit = Math.max(
        1,
        Math.min(PROCESS_HISTORY_MAX_LIMIT, Math.floor(options.limit ?? PROCESS_HISTORY_DEFAULT_LIMIT)),
    )
    const sorted = [...buckets]
        .filter((bucket) => Number.isFinite(bucket.bucketStartMs))
        .sort((a, b) => a.bucketStartMs - b.bucketStartMs)

    let totalSamples = 0
    const aggregates = new Map<string, AggregateState>()
    const selectedName = typeof options.name === 'string' && options.name.trim() ? options.name.trim() : undefined
    const series: ProcessHistorySeriesPoint[] = []

    for (const bucket of sorted) {
        const sampleCount = Math.max(0, nonNegativeInt(bucket.sampleCount))
        totalSamples += sampleCount
        let selectedRow: ProcessHistoryRow | null = null

        for (const rawRow of bucket.rows ?? []) {
            const row = sanitizeProcessHistoryRow(rawRow)
            if (!row) continue
            if (selectedName && row.name === selectedName) selectedRow = row

            const current = aggregates.get(row.name)
            if (current) {
                current.cpuWeightedSum += row.cpuAvg * row.seenSamples
                current.cpuPeak = Math.max(current.cpuPeak, row.cpuPeak)
                current.memoryPeak = Math.max(current.memoryPeak, row.memoryPeak)
                current.diskBytes += row.diskBytes
                current.networkBytes += row.networkBytes
                current.maxProcesses = Math.max(current.maxProcesses, row.maxProcesses)
                current.seenSamples += row.seenSamples
                current.minutesSeen += 1
            } else {
                aggregates.set(row.name, {
                    name: row.name,
                    cpuWeightedSum: row.cpuAvg * row.seenSamples,
                    cpuPeak: row.cpuPeak,
                    memoryPeak: row.memoryPeak,
                    diskBytes: row.diskBytes,
                    networkBytes: row.networkBytes,
                    maxProcesses: row.maxProcesses,
                    seenSamples: row.seenSamples,
                    minutesSeen: 1,
                })
            }
        }

        if (selectedName) {
            series.push(
                selectedRow
                    ? {
                          at: new Date(bucket.bucketStartMs).toISOString(),
                          bucketStartMs: bucket.bucketStartMs,
                          sampleCount,
                          present: true,
                          cpuAvg: selectedRow.cpuAvg,
                          cpuPeak: selectedRow.cpuPeak,
                          memoryPeak: selectedRow.memoryPeak,
                          diskBytes: selectedRow.diskBytes,
                          networkBytes: selectedRow.networkBytes,
                          maxProcesses: selectedRow.maxProcesses,
                          seenSamples: selectedRow.seenSamples,
                      }
                    : {
                          at: new Date(bucket.bucketStartMs).toISOString(),
                          bucketStartMs: bucket.bucketStartMs,
                          sampleCount,
                          present: false,
                          cpuAvg: null,
                          cpuPeak: null,
                          memoryPeak: null,
                          diskBytes: null,
                          networkBytes: null,
                          maxProcesses: null,
                          seenSamples: null,
                      },
            )
        }
    }

    const allEntries = [...aggregates.values()]
        .map((state) => finalizeEntry(state, totalSamples))
        .sort((a, b) => compareDisplayOrder(a, b))

    const result: ProcessHistorySummary = {
        from: new Date(options.fromMs).toISOString(),
        to: new Date(options.toMs).toISOString(),
        totalSamples,
        bucketCount: sorted.length,
        selection: { ...PROCESS_SAMPLE_SELECTION },
        entries: allEntries.slice(0, limit),
    }

    if (selectedName) {
        const selectedState = aggregates.get(selectedName)
        result.selectedName = selectedName
        result.selectedEntry = selectedState ? finalizeEntry(selectedState, totalSamples) : null
        result.series = series
    }

    return result
}
