import { ENERGY_COMPLETE_COVERAGE, type EnergyTotals } from '@fullstack-starter/shared'
import { MS_PER_HOUR, type PeriodBounds } from './zoned-time.js'

/** Energy and coverage that were accounted to one UTC hour. */
export interface HourEnergy {
    bucketStartMs: number
    energyWh: number
    coveredSeconds: number
    expectedSeconds: number
}

/** A tariff period reduced to what pricing needs. */
export interface PricedPeriod {
    effectiveFromMs: number
    pricePerKwh: number
}

/** Lower bound of coverage below which an extrapolated cost would be meaningless. */
export const MIN_COVERAGE_FOR_ESTIMATE = 0.1

const WATT_HOURS_PER_KILOWATT_HOUR = 1000

interface Accumulator {
    energyWh: number
    coveredSeconds: number
    expectedSeconds: number
    pricedWattHourPrice: number
    pricedEnergyWh: number
    unpricedEnergyWh: number
}

function emptyAccumulator(): Accumulator {
    return {
        energyWh: 0,
        coveredSeconds: 0,
        expectedSeconds: 0,
        pricedWattHourPrice: 0,
        pricedEnergyWh: 0,
        unpricedEnergyWh: 0,
    }
}

function lastAtOrBefore(starts: readonly number[], instantMs: number): number {
    let low = 0
    let high = starts.length - 1
    let found = -1
    while (low <= high) {
        const middle = (low + high) >> 1
        if (starts[middle] <= instantMs) {
            found = middle
            low = middle + 1
        } else high = middle - 1
    }
    return found
}

function cutPoints(hour: HourEnergy, boundaries: readonly number[]): number[] {
    const endMs = hour.bucketStartMs + MS_PER_HOUR
    const inside = boundaries.filter((boundary) => boundary > hour.bucketStartMs && boundary < endMs)
    return [hour.bucketStartMs, ...inside, endMs]
}

function addShare(
    accumulator: Accumulator,
    hour: HourEnergy,
    fraction: number,
    tariff: PricedPeriod | undefined,
): void {
    const energyWh = hour.energyWh * fraction
    accumulator.energyWh += energyWh
    accumulator.coveredSeconds += hour.coveredSeconds * fraction
    accumulator.expectedSeconds += hour.expectedSeconds * fraction
    if (!tariff) {
        accumulator.unpricedEnergyWh += energyWh
        return
    }
    accumulator.pricedEnergyWh += energyWh
    accumulator.pricedWattHourPrice += energyWh * tariff.pricePerKwh
}

function costOf(accumulator: Accumulator, anyTariff: boolean): number | null {
    if (!anyTariff) return null
    if (accumulator.pricedEnergyWh > 0) return accumulator.pricedWattHourPrice / WATT_HOURS_PER_KILOWATT_HOUR
    return accumulator.unpricedEnergyWh > 0 ? null : 0
}

function toTotals(accumulator: Accumulator, anyTariff: boolean): EnergyTotals {
    const coverage =
        accumulator.expectedSeconds > 0 ? Math.min(1, accumulator.coveredSeconds / accumulator.expectedSeconds) : null
    const partial = coverage === null || coverage < ENERGY_COMPLETE_COVERAGE
    const cost = costOf(accumulator, anyTariff)
    const estimate =
        cost !== null && partial && coverage !== null && coverage >= MIN_COVERAGE_FOR_ESTIMATE ? cost / coverage : null
    return {
        energyWh: accumulator.energyWh,
        coveredSeconds: accumulator.coveredSeconds,
        expectedSeconds: accumulator.expectedSeconds,
        coverage,
        partial,
        cost,
        unpricedEnergyWh: accumulator.unpricedEnergyWh,
        estimatedFullCost: estimate,
    }
}

/** Totals of one billing period and the totals of all periods together. */
export interface CostReport {
    periods: EnergyTotals[]
    total: EnergyTotals
}

/**
 * Prices hourly energy per billing period.
 *
 * Each UTC hour is cut at every tariff change and period boundary that falls inside it, and the energy, covered time
 * and expected time are shared out by duration, which is exact for a constant load. Every piece is priced with the
 * tariff valid at the start of the piece: `energy / 1000 * price per kWh`. Energy before the first tariff is reported as
 * unpriced and left out of the cost. Cost is never extrapolated for missing coverage. `estimatedFullCost` is the cost
 * scaled to full coverage and exists only for partial periods with at least 10 % coverage.
 * @param hours Hourly energy rows in any order.
 * @param periods Billing periods in ascending order, as returned by `billingPeriods`.
 * @param tariffs Tariff periods in ascending order of `effectiveFromMs`.
 */
export function priceEnergy(
    hours: readonly HourEnergy[],
    periods: readonly PeriodBounds[],
    tariffs: readonly PricedPeriod[],
): CostReport {
    const periodStarts = periods.map((period) => period.startMs)
    const tariffStarts = tariffs.map((tariff) => tariff.effectiveFromMs)
    const boundaries = [...new Set([...periodStarts, ...periods.map((period) => period.endMs), ...tariffStarts])].sort(
        (a, b) => a - b,
    )
    const perPeriod = periods.map(emptyAccumulator)
    const overall = emptyAccumulator()
    for (const hour of hours) {
        const cuts = cutPoints(hour, boundaries)
        for (let index = 0; index + 1 < cuts.length; index++) {
            const pieceStart = cuts[index]
            const periodIndex = lastAtOrBefore(periodStarts, pieceStart)
            if (periodIndex < 0 || pieceStart >= periods[periodIndex].endMs) continue
            const tariffIndex = lastAtOrBefore(tariffStarts, pieceStart)
            const fraction = (cuts[index + 1] - pieceStart) / MS_PER_HOUR
            const tariff = tariffIndex >= 0 ? tariffs[tariffIndex] : undefined
            addShare(perPeriod[periodIndex], hour, fraction, tariff)
            addShare(overall, hour, fraction, tariff)
        }
    }
    const anyTariff = tariffs.length > 0
    return { periods: perPeriod.map((entry) => toTotals(entry, anyTariff)), total: toTotals(overall, anyTariff) }
}
