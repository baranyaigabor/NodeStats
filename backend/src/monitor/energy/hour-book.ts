import type { EnergySlice } from './energy-integrator.js'
import { splitIntoHours } from './zoned-time.js'

/** Energy, covered time and expected time accounted to one UTC hour of one node. */
export interface EnergyHourRow {
    bucketStartMs: number
    energyWh: number
    coveredSeconds: number
    expectedSeconds: number
}

/** Collects the additive contributions of one pass per UTC hour. */
export class HourBook {
    private readonly rows = new Map<number, EnergyHourRow>()

    private row(bucketStartMs: number): EnergyHourRow {
        let row = this.rows.get(bucketStartMs)
        if (!row) {
            row = { bucketStartMs, energyWh: 0, coveredSeconds: 0, expectedSeconds: 0 }
            this.rows.set(bucketStartMs, row)
        }
        return row
    }

    /**
     * Adds integrated energy and the time it covers.
     * @param slices Slices produced by the integrator or by a tier bucket.
     */
    addSlices(slices: readonly EnergySlice[]): void {
        for (const slice of slices) {
            const row = this.row(slice.bucketStartMs)
            row.energyWh += slice.energyWh
            row.coveredSeconds += slice.coveredSeconds
        }
    }

    /**
     * Adds the time the node was expected to report.
     * @param fromMs Start of the expected stretch.
     * @param toMs End of the expected stretch.
     */
    addExpected(fromMs: number, toMs: number): void {
        for (const { bucketStartMs, seconds } of splitIntoHours(fromMs, toMs)) {
            this.row(bucketStartMs).expectedSeconds += seconds
        }
    }

    /** The collected hours in ascending order. */
    entries(): EnergyHourRow[] {
        return [...this.rows.values()].sort((a, b) => a.bucketStartMs - b.bucketStartMs)
    }
}
