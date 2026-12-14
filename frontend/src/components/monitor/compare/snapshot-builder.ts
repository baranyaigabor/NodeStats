/**
 * Assembles an incident snapshot archive from the loaded traces: a versioned manifest, one JSON and one CSV
 * metric file per target and the log excerpts that were available. The manifest is validated against the
 * shared schema before anything is returned.
 * @module
 */
import {
    SNAPSHOT_KIND,
    SNAPSHOT_MANIFEST_FILE,
    SNAPSHOT_SCHEMA_VERSION,
    SnapshotManifestSchema,
    type SnapshotFile,
    type SnapshotLog,
    type SnapshotManifest,
    type SnapshotMetric,
    type SnapshotMissingMetric,
} from '@fullstack-starter/shared'
import { inspectedCsv, type ExportPoint, type ExportTrace } from '../export-data'
import type { CompareNotice } from './compare-data'
import type { CompareWindow } from './compare-link'
import type { ResolvedTarget } from './compare-selection'
import type { CompareTrace } from './compare-series'
import type { LogOutcome } from './snapshot-logs'
import { createZip, type ZipEntry } from './zip-writer'

/** Largest archive the export builds in memory. */
export const SNAPSHOT_BYTE_LIMIT = 64 * 1024 * 1024

/** Series coarser than this many seconds also report their bucket peak in the CSV. */
export const PEAK_MIN_RESOLUTION_SECONDS = 2

/** Message shown when an archive would exceed {@link SNAPSHOT_BYTE_LIMIT}. */
export const SNAPSHOT_TOO_LARGE_MESSAGE =
    'The snapshot is too large. Select a shorter time window or fewer nodes and workloads.'

const MAX_SLUG_LENGTH = 48
const COMBINING_MARKS = /[\u0300-\u036f]/g
const MIME_ZIP = 'application/zip'

/** The time zone the person exporting works in. */
export interface SnapshotZone {
    readonly name: string
    readonly offsetMinutes: number
}

/** Everything a snapshot is built from. */
export interface SnapshotInput {
    readonly window: CompareWindow
    readonly targets: readonly ResolvedTarget[]
    readonly traces: readonly CompareTrace[]
    readonly logs: readonly LogOutcome[]
    readonly notices: readonly CompareNotice[]
    readonly generatedAt: Date
    readonly appVersion: string
    readonly zone: SnapshotZone
}

/** A finished snapshot. */
export interface Snapshot {
    readonly manifest: SnapshotManifest
    readonly entries: readonly ZipEntry[]
    readonly archive: Uint8Array<ArrayBuffer>
    readonly filename: string
    readonly mime: string
}

/**
 * Turns a display name into a safe archive path segment.
 * @param name Name of a node or workload.
 */
export function fileSlug(name: string): string {
    const slug = name
        .normalize('NFKD')
        .replace(COMBINING_MARKS, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, MAX_SLUG_LENGTH)
        .replace(/-+$/g, '')
    return slug || 'item'
}

function isoOrNull(time: number | undefined): string | null {
    return time === undefined ? null : new Date(time).toISOString()
}

function csvPoints(trace: CompareTrace): ExportPoint[] {
    const includePeak = trace.resolutionSeconds > PEAK_MIN_RESOLUTION_SECONDS
    const rows = [
        ...trace.points.map((point) => ({
            t: point.t,
            value: point.value as number | null,
            ...(includePeak ? { peak: point.max } : {}),
        })),
        ...trace.gaps.map(({ from, to }) => ({
            t: Math.round((from + to) / 2),
            value: null,
            ...(includePeak ? { peak: null } : {}),
        })),
    ]
    return rows.sort((left, right) => left.t - right.t)
}

function sourceLabel(target: ResolvedTarget): string {
    return target.kind === 'workload' ? `${target.nodeName} / ${target.name}` : target.name
}

function exportTraces(source: string, traces: readonly CompareTrace[]): ExportTrace[] {
    return traces.map((trace) => ({
        source,
        key: trace.key,
        unit: trace.unit ?? 'unknown',
        points: csvPoints(trace),
    }))
}

function jsonSeries(trace: CompareTrace) {
    return {
        key: trace.key,
        label: trace.label,
        unit: trace.unit,
        resolutionSeconds: trace.resolutionSeconds,
        ...(trace.tier ? { tier: trace.tier } : {}),
        gapOrigin: trace.gapOrigin,
        gaps: trace.gaps.map(({ from, to }) => ({
            from: new Date(from).toISOString(),
            to: new Date(to).toISOString(),
        })),
        points: trace.points.map((point) => ({
            at: new Date(point.t).toISOString(),
            value: point.value,
            min: point.min,
            max: point.max,
        })),
    }
}

function metricRecord(trace: CompareTrace): SnapshotMetric {
    return {
        targetId: trace.targetId,
        key: trace.key,
        label: trace.label,
        unit: trace.unit,
        points: trace.points.length,
        gaps: trace.gaps.length,
        resolutionSeconds: trace.resolutionSeconds,
        ...(trace.tier ? { tier: trace.tier } : {}),
        firstAt: isoOrNull(trace.points[0]?.t),
        lastAt: isoOrNull(trace.points[trace.points.length - 1]?.t),
    }
}

function missingRecord({ targetId, key, kind }: CompareNotice): SnapshotMissingMetric {
    return { targetId, key, reason: kind === 'failed' ? 'load-failed' : 'not-reported' }
}

function encode(text: string): Uint8Array {
    return new TextEncoder().encode(text)
}

function targetEntries(
    target: ResolvedTarget,
    index: number,
    traces: readonly CompareTrace[],
    window: CompareWindow,
): { entries: ZipEntry[]; files: SnapshotFile[] } {
    const base = `metrics/${String(index + 1).padStart(2, '0')}-${fileSlug(target.name)}`
    const own = traces.filter((trace) => trace.targetId === target.id)
    const json = encode(
        JSON.stringify({ schemaVersion: SNAPSHOT_SCHEMA_VERSION, target, window, series: own.map(jsonSeries) }),
    )
    const csv = encode(inspectedCsv(exportTraces(sourceLabel(target), own)))
    return {
        entries: [
            { path: `${base}.json`, data: json },
            { path: `${base}.csv`, data: csv },
        ],
        files: [
            { path: `${base}.json`, kind: 'metrics-json', bytes: json.length },
            { path: `${base}.csv`, kind: 'metrics-csv', bytes: csv.length },
        ],
    }
}

function logEntries(
    targets: readonly ResolvedTarget[],
    logs: readonly LogOutcome[],
): { entries: ZipEntry[]; files: SnapshotFile[]; records: SnapshotLog[] } {
    const entries: ZipEntry[] = []
    const files: SnapshotFile[] = []
    const records: SnapshotLog[] = []
    for (const outcome of logs) {
        if (outcome.status === 'unavailable') {
            records.push({ status: 'unavailable', targetId: outcome.targetId, reason: outcome.reason })
            continue
        }
        const index = targets.findIndex(({ id }) => id === outcome.targetId)
        const path = `logs/${String(index + 1).padStart(2, '0')}-${fileSlug(targets[index]?.name ?? 'workload')}.txt`
        const data = encode(outcome.text)
        entries.push({ path, data })
        files.push({ path, kind: 'log', bytes: data.length })
        records.push({ status: 'included', targetId: outcome.targetId, file: path, bytes: data.length })
    }
    return { entries, files, records }
}

function archiveName(generatedAt: Date): string {
    const stamp = generatedAt
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d+Z$/, 'Z')
    return `nodestats-snapshot-${stamp}.zip`
}

/**
 * Builds the snapshot archive.
 * @param input Window, targets, loaded traces, log outcomes and environment details.
 * @throws ZodError when the assembled manifest violates the shared schema.
 * @throws ZipError when the entries cannot be archived.
 * @throws Error with {@link SNAPSHOT_TOO_LARGE_MESSAGE} when the archive exceeds the size limit.
 */
export function buildSnapshot(input: SnapshotInput): Snapshot {
    const { window, targets, traces, logs, notices, generatedAt, appVersion, zone } = input
    const perTarget = targets.map((target, index) => targetEntries(target, index, traces, window))
    const logParts = logEntries(targets, logs)
    const manifest = SnapshotManifestSchema.parse({
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        kind: SNAPSHOT_KIND,
        generatedAt: generatedAt.toISOString(),
        appVersion,
        window: { ...window, timezone: zone.name, utcOffsetMinutes: zone.offsetMinutes },
        targets,
        metrics: traces.map(metricRecord),
        missingMetrics: notices.map(missingRecord),
        files: [...perTarget.flatMap(({ files }) => files), ...logParts.files],
        logs: logParts.records,
    })
    const entries: ZipEntry[] = [
        { path: SNAPSHOT_MANIFEST_FILE, data: encode(JSON.stringify(manifest, null, 2)) },
        ...perTarget.flatMap(({ entries: own }) => own),
        ...logParts.entries,
    ]
    if (entries.reduce((sum, { data }) => sum + data.length, 0) > SNAPSHOT_BYTE_LIMIT) {
        throw new Error(SNAPSHOT_TOO_LARGE_MESSAGE)
    }
    return {
        manifest,
        entries,
        archive: createZip(entries, generatedAt),
        filename: archiveName(generatedAt),
        mime: MIME_ZIP,
    }
}
