/**
 * Model of the disk queue and latency readings. A latency reading is an average per completed operation and is
 * always worded as one. A percentile is shown only with the label of what it measures: a percentile of
 * individual operations when the agent measured it, and a percentile of the per interval averages otherwise.
 * A missing value is never turned into zero, and a gap in a series stays a gap.
 * @module
 */
import type { Reading } from '../data'

/** Identity of one reading of a disk, as the suffix of its metric key. */
export type IoField = 'queue_depth' | 'inflight' | 'latency.read' | 'latency.write'

/** Description of one reading of a disk. */
export interface IoFieldSpec {
    readonly field: IoField
    readonly label: string
    readonly unit: string
    /** What the number means, shown under it while there is a value. */
    readonly caption: string
}

/** The readings of a disk, in display order. */
export const IO_FIELDS: readonly IoFieldSpec[] = [
    {
        field: 'queue_depth',
        label: 'Queue depth (time average)',
        unit: 'ops',
        caption: 'Operations in flight, averaged over the interval',
    },
    {
        field: 'inflight',
        label: 'In flight (now)',
        unit: 'ops',
        caption: 'Operations in flight at the moment of the sample',
    },
    {
        field: 'latency.read',
        label: 'Average read latency',
        unit: 'ms',
        caption: 'Average per completed read, not a percentile',
    },
    {
        field: 'latency.write',
        label: 'Average write latency',
        unit: 'ms',
        caption: 'Average per completed write, not a percentile',
    },
]

const NO_INTERVAL_VALUE =
    'No interval value: the disk was reset or appeared just now, or the interval was too long to average.'
const NO_LATENCY_VALUE =
    'No latency value: the disk completed no operations in the interval, or this platform does not report it.'
const NOT_REPORTED = 'This platform does not report this value for the disk.'

/** One reading of a disk with the text that explains it. */
export interface IoReadingView {
    readonly spec: IoFieldSpec
    /** The reading as reported, or a placeholder without a value and with the reason. */
    readonly reading: Reading
    /** Whether the host reported a value for it. */
    readonly present: boolean
}

/**
 * Key of one reading of a disk.
 * @param prefix Prefix of the disk, for example `storage.sda`.
 * @param field Reading of the disk.
 */
export function ioKey(prefix: string, field: IoField): string {
    return `${prefix}.${field}`
}

function missingReason(field: IoField, siblings: ReadonlySet<IoField>): string {
    if (field === 'latency.read' || field === 'latency.write') {
        return siblings.size > 0 ? NO_LATENCY_VALUE : NOT_REPORTED
    }
    if (field === 'queue_depth' && siblings.has('inflight')) return NO_INTERVAL_VALUE
    return NOT_REPORTED
}

function presentFields(byKey: ReadonlyMap<string, Reading>, prefix: string): Set<IoField> {
    return new Set(
        IO_FIELDS.filter(({ field }) => byKey.get(ioKey(prefix, field))?.value != null).map(({ field }) => field),
    )
}

/**
 * Collects the queue and latency readings of one disk. A reading the host did not send, or sent without a
 * value, becomes a placeholder that says why there is no number.
 * @param byKey Latest readings of the node by key.
 * @param prefix Prefix of the disk, for example `storage.sda`.
 */
export function ioReadings(byKey: ReadonlyMap<string, Reading>, prefix: string): IoReadingView[] {
    const present = presentFields(byKey, prefix)
    return IO_FIELDS.map((spec) => {
        const key = ioKey(prefix, spec.field)
        const reported = byKey.get(key)
        const has = present.has(spec.field)
        const siblings = new Set([...present].filter((field) => field !== spec.field))
        const reading: Reading =
            reported && has
                ? reported
                : {
                      key,
                      label: spec.label,
                      value: null,
                      unit: spec.unit,
                      group: 'storage',
                      reason: reported?.reason ?? missingReason(spec.field, siblings),
                  }
        return { spec, reading, present: has }
    })
}

/**
 * Whether the disk reports any queue or latency reading, so the panel can stay out of the way of a platform
 * that has none.
 * @param views Readings from {@link ioReadings}.
 */
export function hasIoReadings(views: readonly IoReadingView[]): boolean {
    return views.some(({ present }) => present)
}

/** What a percentile is a percentile of. */
export type PercentileBasis = 'operations' | 'intervalAverages'

/** Label and explanation of a percentile. */
export interface PercentileWording {
    readonly label: string
    readonly explanation: string
}

const PERCENTILE_EXPLANATIONS: Record<PercentileBasis, string> = {
    operations: 'Measured over individual operations.',
    intervalAverages:
        'A percentile of the average latencies of the sampling intervals, not of individual operations. A slow operation inside an interval is averaged away.',
}

/**
 * Words a percentile so a percentile of averages can never be read as a percentile of operations.
 * @param percentile 95 or 99.
 * @param direction Read or write.
 * @param basis What the percentile is computed over.
 */
export function percentileWording(
    percentile: 95 | 99,
    direction: 'read' | 'write',
    basis: PercentileBasis,
): PercentileWording {
    const noun = basis === 'operations' ? 'operation latency' : 'interval average latency'
    return {
        label: `P${percentile} ${direction} ${noun}`,
        explanation: PERCENTILE_EXPLANATIONS[basis],
    }
}

/** Latest percentile of a series. */
export type PercentileReading =
    | { readonly kind: 'value'; readonly value: number; readonly at: string }
    | { readonly kind: 'missing'; readonly at: string }
    | { readonly kind: 'absent' }

/** A point of a history series as far as this model needs it. */
export interface PercentilePoint {
    readonly at: string
    readonly p95?: number
    readonly p95Missing?: boolean
}

/**
 * Reads the latest percentile of a series. The server computes it from the distribution it stores, which for a
 * latency series is the distribution of the interval averages. A bucket without a distribution reads as
 * `missing`, and a series without any percentile field as `absent`.
 * @param points Points of the series in time order.
 */
export function latestPercentile(points: readonly PercentilePoint[] | undefined): PercentileReading {
    for (let index = (points?.length ?? 0) - 1; index >= 0; index -= 1) {
        const point = points![index]!
        if (point.p95 !== undefined && Number.isFinite(point.p95))
            return { kind: 'value', value: point.p95, at: point.at }
        if (point.p95Missing === true) return { kind: 'missing', at: point.at }
    }
    return { kind: 'absent' }
}

/** A percentile the agent measured over individual operations. */
export interface OperationPercentile {
    readonly key: string
    readonly wording: PercentileWording
    readonly reading: Reading
}

const OPERATION_PERCENTILES = [
    { percentile: 95, direction: 'read' },
    { percentile: 95, direction: 'write' },
    { percentile: 99, direction: 'read' },
    { percentile: 99, direction: 'write' },
] as const

/**
 * Collects the percentiles a disk reports from individual operations (`latency.read.p95` and the like). They
 * appear only when the agent measures per operation times or a histogram; a platform that reports averages
 * only has none, and no percentile is invented for it.
 * @param byKey Latest readings of the node by key.
 * @param prefix Prefix of the disk.
 */
export function operationPercentiles(byKey: ReadonlyMap<string, Reading>, prefix: string): OperationPercentile[] {
    return OPERATION_PERCENTILES.flatMap(({ percentile, direction }) => {
        const key = `${prefix}.latency.${direction}.p${percentile}`
        const reading = byKey.get(key)
        if (reading?.value == null) return []
        return [{ key, wording: percentileWording(percentile, direction, 'operations'), reading }]
    })
}

/**
 * Keys of the latency series whose interval percentile is read from history.
 * @param prefix Prefix of the disk.
 */
export function latencySeriesKeys(prefix: string): readonly [string, string] {
    return [ioKey(prefix, 'latency.read'), ioKey(prefix, 'latency.write')]
}
