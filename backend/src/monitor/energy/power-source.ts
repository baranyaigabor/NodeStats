import type { EnergySource } from '@fullstack-starter/shared'
import { z } from 'zod'
import type { SourceKind } from './energy-integrator.js'

/** The reading of a node's latest sample that source selection looks at. */
export interface PowerMetric {
    key: string
    label: string | null
    unit: string
    group: string
    scope: string | null
    value: number | null
}

/** Metric key of the macOS system load, the one reading that is documented as the whole machine's draw. */
export const SYSTEM_LOAD_KEY = 'power.system.load'

const HOST_SCOPE = 'host'
const BATTERY_SCOPE = 'battery'
const POWER_GROUP = 'power'
const PARTIAL_KEY_FAMILIES = /^power\.(?:rapl|soc)\./
const PARTIAL_LABEL_DOMAINS = /gpu|\bcpu\b|package|\bcores?\b|dram|\bsoc\b|\bane\b|battery/i
const BATTERY_KEY_FAMILY = /^power\.(?:battery|supply)\./

/**
 * Tells how a metric reports energy.
 * @param unit Unit of the metric.
 * @returns `power` for watts, `counter` for watt hours and `null` for anything else.
 */
export function sourceKindOfUnit(unit: string): SourceKind | null {
    if (unit === 'W') return 'power'
    if (unit === 'Wh') return 'counter'
    return null
}

function isMeasurable(metric: PowerMetric): boolean {
    return metric.group === POWER_GROUP && sourceKindOfUnit(metric.unit) !== null
}

/**
 * Tells whether a metric describes the whole machine. Only the documented macOS system load and host scoped meters
 * that name no component qualify. Chip, CPU package and GPU readings are partial and are never summed into a host
 * total, because their domains overlap on some platforms.
 * @param metric Candidate power metric.
 */
export function isHostTotal(metric: PowerMetric): boolean {
    if (metric.key === SYSTEM_LOAD_KEY) return true
    if (metric.scope !== HOST_SCOPE || PARTIAL_KEY_FAMILIES.test(metric.key)) return false
    return !PARTIAL_LABEL_DOMAINS.test(metric.label ?? '')
}

function byKey(a: PowerMetric, b: PowerMetric): number {
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

function candidates(metrics: readonly PowerMetric[]): PowerMetric[] {
    return metrics.filter((metric) => isMeasurable(metric) && metric.value !== null).sort(byKey)
}

/**
 * Picks the source a node's energy is accounted from when the owner chose none.
 *
 * The rule is deterministic and uses exactly one metric:
 * 1. the macOS system load (`power.system.load`);
 * 2. otherwise the first host scoped watt meter, in key order, that names no component;
 * 3. otherwise the first remaining watt reading in key order that is not a battery flow, flagged as partial.
 *
 * Watt hour counters are never chosen automatically because a reset cannot be told from a counter wrap without the
 * owner's knowledge.
 * @param metrics Power group readings of the latest sample.
 * @returns The chosen metric, or `null` when the node reports no usable watt reading.
 */
export function chooseAutomaticSource(metrics: readonly PowerMetric[]): PowerMetric | null {
    const watts = candidates(metrics).filter((metric) => metric.unit === 'W')
    const system = watts.find((metric) => metric.key === SYSTEM_LOAD_KEY)
    if (system) return system
    const hostMeter = watts.find((metric) => isHostTotal(metric))
    if (hostMeter) return hostMeter
    return watts.find((metric) => metric.scope !== BATTERY_SCOPE && !BATTERY_KEY_FAMILY.test(metric.key)) ?? null
}

/**
 * Finds a metric that the owner may designate as source.
 * @param metrics Power group readings of the latest sample.
 * @param key Requested metric key.
 */
export function findSelectableSource(metrics: readonly PowerMetric[], key: string): PowerMetric | null {
    return candidates(metrics).find((metric) => metric.key === key) ?? null
}

/**
 * Describes a chosen metric for API responses.
 * @param metric The chosen metric.
 * @param selection Whether the server or the owner chose it.
 */
export function describeSource(metric: PowerMetric, selection: EnergySource['selection']): EnergySource {
    return {
        key: metric.key,
        label: metric.label,
        unit: metric.unit === 'Wh' ? 'Wh' : 'W',
        completeness: isHostTotal(metric) ? 'host' : 'partial',
        selection,
    }
}

const StoredMetricSchema = z.object({
    key: z.string(),
    label: z.string().nullable().optional(),
    unit: z.string(),
    group: z.string(),
    scope: z.string().nullable().optional(),
    value: z.number().nullable(),
})

/**
 * Reads the power group of a node's stored latest metrics. Entries that do not look like metrics are dropped.
 * @param stored The `metrics` JSON of the node row.
 */
export function parsePowerMetrics(stored: unknown): PowerMetric[] {
    if (!Array.isArray(stored)) return []
    return stored.flatMap((entry: unknown) => {
        const parsed = StoredMetricSchema.safeParse(entry)
        if (!parsed.success || parsed.data.group !== POWER_GROUP) return []
        const { label, scope, ...rest } = parsed.data
        return [{ ...rest, label: label ?? null, scope: scope ?? null }]
    })
}

/** The metric a node's energy is accounted from and who chose it. */
export interface ResolvedSource {
    metric: PowerMetric
    selection: EnergySource['selection']
}

/**
 * Applies the source rule: the owner's override wins and is never replaced silently, otherwise the automatic choice.
 * @param metrics Power group readings of the latest sample.
 * @param overrideKey Metric key the owner designated, or `null`.
 */
export function resolveSource(metrics: readonly PowerMetric[], overrideKey: string | null): ResolvedSource | null {
    if (overrideKey !== null) {
        const metric = findSelectableSource(metrics, overrideKey)
        return metric ? { metric, selection: 'manual' } : null
    }
    const metric = chooseAutomaticSource(metrics)
    return metric ? { metric, selection: 'automatic' } : null
}
