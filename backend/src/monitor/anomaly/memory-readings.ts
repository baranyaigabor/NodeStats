import { createHash } from 'node:crypto'
import {
    sectionIsCurrent,
    type MemorySubject,
    type MonitorMetric,
    type MonitorSample,
    type ProcessSample,
    type WatchedProcessEntry,
} from '@fullstack-starter/shared'

/** One known memory reading of a workload or process taken from a sample. */
export type MemoryReading = {
    subject: MemorySubject
    bytes: number
    epoch: string
    limitBytes: number | null
    replicas: number | null
}

const WORKLOAD_MEMORY = /^(workload[.](?:docker|kubernetes)[.][a-f0-9]{1,132})[.]memory[.]used$/
const SUBJECT_ID_LIMIT = 192
const SLUG_LIMIT = 80
const NAME_LIMIT = 160
const NAME_DIGEST_LENGTH = 8
const PROCESS_PREFIX = 'process.'

type NamedProcess = ProcessSample['processes'][number]

function knownBytes(metric: MonitorMetric | undefined): number | null {
    if (!metric || metric.unit !== 'B' || metric.value === null) return null
    return Number.isFinite(metric.value) && metric.value >= 0 ? metric.value : null
}

function knownPositive(metric: MonitorMetric | undefined): number | null {
    const value = knownBytes(metric)
    return value !== null && value > 0 ? value : null
}

function knownCount(metric: MonitorMetric | undefined): number | null {
    if (!metric || metric.value === null || !Number.isInteger(metric.value) || metric.value < 0) return null
    return metric.value
}

/**
 * Builds the stable subject id of a watched process name.
 * @param name Process name as the agent reports it.
 */
export function processSubjectId(name: string): string {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '_')
        .slice(0, SLUG_LIMIT)
    const digest = createHash('sha256').update(name).digest('hex').slice(0, NAME_DIGEST_LENGTH)
    return (PROCESS_PREFIX + slug + '.' + digest).slice(0, SUBJECT_ID_LIMIT)
}

/**
 * Reads the memory in use of every workload of a sample. A workload whose memory is unknown is left out, never zero.
 * The number of running containers stands for the replica count, so a scaling event can cut a series.
 * @param metrics Metrics of one sample.
 * @param limit Most workloads kept, largest memory first.
 */
export function workloadMemoryReadings(metrics: readonly MonitorMetric[], limit: number): MemoryReading[] {
    const byKey = new Map(metrics.map((metric) => [metric.key, metric]))
    const readings: MemoryReading[] = []
    for (const metric of metrics) {
        const id = WORKLOAD_MEMORY.exec(metric.key)?.[1]
        const bytes = id ? knownBytes(metric) : null
        if (!id || bytes === null) continue
        readings.push({
            subject: { kind: 'workload', id, name: (byKey.get(id + '.present')?.label ?? id).slice(0, NAME_LIMIT) },
            bytes,
            epoch: '',
            limitBytes: knownPositive(byKey.get(id + '.memory.limit')),
            replicas: knownCount(byKey.get(id + '.storage.coverage.expected')),
        })
    }
    return readings.sort((a, b) => b.bytes - a.bytes).slice(0, limit)
}

function largest(processes: readonly NamedProcess[]): NamedProcess {
    return processes.reduce((best, next) =>
        next.memory > best.memory || (next.memory === best.memory && next.pid < best.pid) ? next : best,
    )
}

/**
 * Reads the memory of the watched processes from a partial process snapshot. When several instances share a name the
 * largest one is followed. A watched process that is missing from the snapshot yields no reading, because a partial
 * snapshot never proves that a process is gone. The start identifier of the instance becomes the epoch of the series.
 * @param processes Processes of the snapshot.
 * @param watched Process names an account selected.
 */
export function processMemoryReadings(
    processes: readonly NamedProcess[],
    watched: ReadonlySet<string>,
): MemoryReading[] {
    const byName = new Map<string, NamedProcess[]>()
    for (const candidate of processes) {
        if (watched.has(candidate.name)) byName.set(candidate.name, [...(byName.get(candidate.name) ?? []), candidate])
    }
    return [...byName].map(([name, instances]) => {
        const instance = largest(instances)
        return {
            subject: { kind: 'process', id: processSubjectId(name), name: name.slice(0, NAME_LIMIT) },
            bytes: instance.memory,
            epoch: instance.started,
            limitBytes: null,
            replicas: null,
        }
    })
}

/**
 * Picks the process snapshot of a sample: the `processSample` section while it is fresh, otherwise the Task
 * Manager list. A stale, denied or unsupported section carries no new reading and is never replayed.
 * @param sample Validated sample.
 */
export function sampleProcesses(sample: MonitorSample): readonly NamedProcess[] {
    const section = sample.processSample
    if (section && sectionIsCurrent(section)) return section.processes
    return sample.tasks?.processes ?? []
}

/**
 * Reads memory bytes for watched processes from a current `watchedProcesses` section.
 * Returns a map of watch names that were authoritatively covered by the section (including entries
 * with `instances: 0`, which map to `null` so callers do not fall back to a stale snapshot).
 */
export function watchedProcessMemoryReadings(
    entries: readonly WatchedProcessEntry[],
    watched: ReadonlySet<string>,
): { readings: MemoryReading[]; covered: Set<string> } {
    const readings: MemoryReading[] = []
    const covered = new Set<string>()
    for (const entry of entries) {
        if (!watched.has(entry.name)) continue
        covered.add(entry.name)
        if (entry.instances <= 0 || !Number.isFinite(entry.memory) || entry.memory < 0) continue
        readings.push({
            subject: { kind: 'process', id: processSubjectId(entry.name), name: entry.name.slice(0, NAME_LIMIT) },
            bytes: entry.memory,
            epoch: entry.newestStarted ?? entry.oldestStarted ?? '',
            limitBytes: null,
            replicas: null,
        })
    }
    return { readings, covered }
}

/**
 * Reads watched process memory from a sample, preferring the current `watchedProcesses` section
 * so quiet processes outside `processSample` are tracked, and falling back to `processSample` (or
 * `tasks`) for older agents or watch names not yet covered by `watchedProcesses`.
 */
export function sampleProcessMemoryReadings(sample: MonitorSample, watched: ReadonlySet<string>): MemoryReading[] {
    if (!watched.size) return []
    const watchedSection = sample.watchedProcesses
    if (watchedSection && sectionIsCurrent(watchedSection)) {
        const { readings, covered } = watchedProcessMemoryReadings(watchedSection.processes, watched)
        const remaining = new Set([...watched].filter((name) => !covered.has(name)))
        if (!remaining.size) return readings
        const processes = sampleProcesses(sample)
        return processes.length ? [...readings, ...processMemoryReadings(processes, remaining)] : readings
    }
    const processes = sampleProcesses(sample)
    return processes.length ? processMemoryReadings(processes, watched) : []
}
