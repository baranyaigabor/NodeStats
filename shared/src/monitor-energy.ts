import { z } from 'zod'
import { MonitorMetricSchema } from './monitor.js'

/** Highest number of tariff periods one account may keep. */
export const ENERGY_MAX_TARIFFS = 50

/** Highest accepted unit price in the tariff currency per kWh. */
export const ENERGY_MAX_PRICE_PER_KWH = 1_000_000

/** Lowest accepted unit price in the tariff currency per kWh, the resolution at which prices are stored. */
export const ENERGY_MIN_PRICE_PER_KWH = 0.000001

/** Most periods one energy response contains. */
export const ENERGY_MAX_PERIODS = 410

/** Longest window in days that is accepted with day granularity. */
export const ENERGY_MAX_DAY_RANGE_DAYS = 400

/** Longest window in days that is accepted with month granularity. */
export const ENERGY_MAX_MONTH_RANGE_DAYS = 1100

/** Share of the expected time a period must be covered by samples to count as complete. */
export const ENERGY_COMPLETE_COVERAGE = 0.98

const MS_PER_DAY = 86_400_000

let knownCurrencies: ReadonlySet<string> | undefined

function currencies(): ReadonlySet<string> {
    knownCurrencies ??= new Set(Intl.supportedValuesOf('currency'))
    return knownCurrencies
}

/**
 * Tells whether a string names an IANA time zone that the runtime understands.
 * @param timeZone Candidate zone such as `Europe/Budapest`.
 */
export function isValidTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone })
        return true
    } catch {
        return false
    }
}

const timestamp = z.iso.datetime({ offset: true })

/** ISO 4217 alphabetic currency code, for example `HUF` or `EUR`. */
export const EnergyCurrencySchema = z
    .string()
    .regex(/^[A-Z]{3}$/, 'Use a three letter ISO 4217 currency code.')
    .refine((code) => currencies().has(code), 'Unknown currency code.')

/** IANA time zone in which billing days and months are cut. */
export const EnergyTimeZoneSchema = z.string().min(1).max(64).refine(isValidTimeZone, 'Unknown IANA time zone.')

/** Fields a client supplies for one tariff period. */
export const EnergyTariffInputSchema = z.object({
    effectiveFrom: timestamp,
    currency: EnergyCurrencySchema,
    pricePerKwh: z.number().min(ENERGY_MIN_PRICE_PER_KWH).max(ENERGY_MAX_PRICE_PER_KWH),
    billingTimeZone: EnergyTimeZoneSchema,
})

/** One stored tariff period. It applies from `effectiveFrom` until the next period starts. */
export const EnergyTariffSchema = EnergyTariffInputSchema.extend({ id: z.uuid() })

/** All tariff periods of an account in ascending order of `effectiveFrom`. */
export const EnergyTariffListSchema = z.object({
    tariffs: z.array(EnergyTariffSchema).max(ENERGY_MAX_TARIFFS),
})

/** Length of one period of an energy report. */
export const EnergyGranularitySchema = z.enum(['day', 'month'])

const windowBounds = { from: timestamp.optional(), to: timestamp.optional() }

/**
 * Query of the energy endpoints. Supply both bounds or neither. Without bounds the report covers the last 30 days or the
 * last 12 months, ending now.
 */
export const EnergyQuerySchema = z
    .object({ ...windowBounds, granularity: EnergyGranularitySchema.default('day') })
    .superRefine((query, ctx) => {
        if ((query.from === undefined) !== (query.to === undefined)) {
            ctx.addIssue({ code: 'custom', message: 'Supply both from and to, or neither.' })
            return
        }
        if (query.from === undefined || query.to === undefined) return
        const days = (Date.parse(query.to) - Date.parse(query.from)) / MS_PER_DAY
        const limit = query.granularity === 'day' ? ENERGY_MAX_DAY_RANGE_DAYS : ENERGY_MAX_MONTH_RANGE_DAYS
        if (!(days > 0 && days <= limit)) {
            ctx.addIssue({
                code: 'custom',
                message: `The end must follow the start and the window must be at most ${limit} days.`,
            })
        }
    })

/** How completely a power source describes the whole machine. */
export const EnergyCompletenessSchema = z.enum(['host', 'partial'])

/** Whether the source was chosen by the server or by the account owner. */
export const EnergySelectionSchema = z.enum(['automatic', 'manual'])

/** The one metric a node's energy is accounted from. */
export const EnergySourceSchema = z.object({
    key: MonitorMetricSchema.shape.key,
    label: z.string().max(160).nullable(),
    unit: z.enum(['W', 'Wh']),
    completeness: EnergyCompletenessSchema,
    selection: EnergySelectionSchema,
})

/** Request body that overrides the source, or clears the override with `null`. */
export const EnergySourceInputSchema = z.object({ key: MonitorMetricSchema.shape.key.nullable() })

/** The source in effect after an override change, or `null` when the node reports no usable power reading. */
export const EnergySourceResponseSchema = z.object({ source: EnergySourceSchema.nullable() })

/** Energy, coverage and cost of a window. Cost covers the priced part of the energy only. */
export const EnergyTotalsSchema = z.object({
    energyWh: z.number().nonnegative(),
    coveredSeconds: z.number().nonnegative(),
    expectedSeconds: z.number().nonnegative(),
    coverage: z.number().min(0).max(1).nullable(),
    partial: z.boolean(),
    cost: z.number().nonnegative().nullable(),
    unpricedEnergyWh: z.number().nonnegative(),
    estimatedFullCost: z.number().nonnegative().nullable(),
})

/** One local billing day or month. */
export const EnergyPeriodSchema = EnergyTotalsSchema.extend({ start: timestamp, end: timestamp })

const reportFields = {
    granularity: EnergyGranularitySchema,
    timeZone: z.string(),
    currency: z.string().nullable(),
    tariffSet: z.boolean(),
    periods: z.array(EnergyPeriodSchema).max(ENERGY_MAX_PERIODS),
    total: EnergyTotalsSchema,
}

/** Energy and cost of one node. */
export const NodeEnergySchema = z.object({
    nodeId: z.uuid(),
    source: EnergySourceSchema.nullable(),
    ...reportFields,
})

/** Energy and cost summed over every node of the account. */
export const AccountEnergySchema = z.object({ trackedNodes: z.number().int().nonnegative(), ...reportFields })

export type EnergyTariffInput = z.infer<typeof EnergyTariffInputSchema>
export type EnergyTariff = z.infer<typeof EnergyTariffSchema>
export type EnergyGranularity = z.infer<typeof EnergyGranularitySchema>
export type EnergyQuery = z.infer<typeof EnergyQuerySchema>
export type EnergySource = z.infer<typeof EnergySourceSchema>
export type EnergySourceResponse = z.infer<typeof EnergySourceResponseSchema>
export type EnergyTotals = z.infer<typeof EnergyTotalsSchema>
export type EnergyPeriod = z.infer<typeof EnergyPeriodSchema>
export type NodeEnergy = z.infer<typeof NodeEnergySchema>
export type AccountEnergy = z.infer<typeof AccountEnergySchema>
