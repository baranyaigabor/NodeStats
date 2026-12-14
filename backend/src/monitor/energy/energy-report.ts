import {
    ENERGY_MAX_PERIODS,
    type EnergyGranularity,
    type EnergyPeriod,
    type EnergyQuery,
    type EnergySource,
    type EnergyTariff,
    type EnergyTotals,
} from '@fullstack-starter/shared'
import { priceEnergy, type HourEnergy } from './energy-cost.js'
import type { SourceKind } from './energy-integrator.js'
import { describeSource, resolveSource, sourceKindOfUnit, type PowerMetric } from './power-source.js'
import { MS_PER_DAY, billingPeriods } from './zoned-time.js'

/** Time zone of the report when the account has no tariff yet. */
export const DEFAULT_REPORT_TIME_ZONE = 'UTC'

const DEFAULT_DAY_WINDOW_DAYS = 30
const DEFAULT_MONTH_WINDOW_DAYS = 365

/** The reporting window after defaults were applied. */
export interface ReportWindow {
    granularity: EnergyGranularity
    fromMs: number
    toMs: number
}

/** Energy and cost of a node or an account, without the identity of what it describes. */
export interface EnergyReportBody {
    granularity: EnergyGranularity
    timeZone: string
    currency: string | null
    tariffSet: boolean
    periods: EnergyPeriod[]
    total: EnergyTotals
}

/**
 * Applies the default window: the last 30 days for day granularity and the last 12 months for month granularity,
 * both ending now.
 * @param query Parsed query, with both bounds or none.
 * @param nowMs Current time in epoch milliseconds.
 */
export function resolveWindow(query: EnergyQuery, nowMs: number): ReportWindow {
    if (query.from !== undefined && query.to !== undefined)
        return { granularity: query.granularity, fromMs: Date.parse(query.from), toMs: Date.parse(query.to) }
    const days = query.granularity === 'day' ? DEFAULT_DAY_WINDOW_DAYS : DEFAULT_MONTH_WINDOW_DAYS
    return { granularity: query.granularity, fromMs: nowMs - days * MS_PER_DAY, toMs: nowMs }
}

/**
 * Cuts the window into the account's local billing periods.
 * @param tariffs Tariff periods of the account. Their shared zone cuts the periods, UTC applies without a tariff.
 * @param window The reporting window.
 * @throws RangeError When the window holds more periods than one response may carry.
 */
export function periodsFor(tariffs: readonly EnergyTariff[], window: ReportWindow) {
    const timeZone = tariffs[0]?.billingTimeZone ?? DEFAULT_REPORT_TIME_ZONE
    return {
        timeZone,
        periods: billingPeriods(timeZone, window.granularity, window.fromMs, window.toMs, ENERGY_MAX_PERIODS),
    }
}

/**
 * Prices the hourly energy of the periods and shapes the response.
 * @param tariffs Tariff periods of the account in ascending order.
 * @param window The reporting window.
 * @param timeZone Zone the periods were cut in.
 * @param periods Billing periods in ascending order.
 * @param hours Hourly energy that overlaps the periods.
 */
export function buildReport(
    tariffs: readonly EnergyTariff[],
    window: ReportWindow,
    timeZone: string,
    periods: ReturnType<typeof billingPeriods>,
    hours: readonly HourEnergy[],
): EnergyReportBody {
    const priced = priceEnergy(
        hours,
        periods,
        tariffs.map((tariff) => ({
            effectiveFromMs: Date.parse(tariff.effectiveFrom),
            pricePerKwh: tariff.pricePerKwh,
        })),
    )
    return {
        granularity: window.granularity,
        timeZone,
        currency: tariffs[0]?.currency ?? null,
        tariffSet: tariffs.length > 0,
        periods: periods.map((period, index) => ({
            start: new Date(period.startMs).toISOString(),
            end: new Date(period.endMs).toISOString(),
            ...priced.periods[index],
        })),
        total: priced.total,
    }
}

/** What the response needs of a cursor to describe the source in effect. */
export interface TrackedSource {
    sourceKey: string
    kind: SourceKind
}

/**
 * Describes the source a node's energy is accounted from.
 *
 * A node that is tracked keeps the source it was started with. A node that is not tracked yet shows what the source
 * rule would choose.
 * @param metrics Power readings of the node's latest sample.
 * @param overrideKey Metric key the owner designated, or `null`.
 * @param tracked The node's cursor, or `null`.
 */
export function describeEffectiveSource(
    metrics: readonly PowerMetric[],
    overrideKey: string | null,
    tracked: TrackedSource | null,
): EnergySource | null {
    if (!tracked) {
        const resolved = resolveSource(metrics, overrideKey)
        return resolved ? describeSource(resolved.metric, resolved.selection) : null
    }
    const selection = overrideKey === tracked.sourceKey ? 'manual' : 'automatic'
    const metric = metrics.find((candidate) => candidate.key === tracked.sourceKey)
    if (metric && sourceKindOfUnit(metric.unit) === tracked.kind) return describeSource(metric, selection)
    return {
        key: tracked.sourceKey,
        label: null,
        unit: tracked.kind === 'counter' ? 'Wh' : 'W',
        completeness: 'partial',
        selection,
    }
}
