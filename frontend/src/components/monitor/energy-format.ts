import {
    ENERGY_MAX_PRICE_PER_KWH,
    ENERGY_MIN_PRICE_PER_KWH,
    EnergyTariffInputSchema,
    type EnergyPeriod,
    type EnergySource,
    type EnergyTariff,
    type EnergyTariffInput,
    type EnergyTotals,
} from '@fullstack-starter/shared'

const WATT_HOURS_PER_KILOWATT_HOUR = 1000
const PERCENT = 100
const SECONDS_PER_DAY = 86_400
const MS_PER_SECOND = 1000
const MS_PER_DAY = SECONDS_PER_DAY * MS_PER_SECOND
const NO_VALUE = '—'
const LARGE_KWH = 100
const MEDIUM_KWH = 10
const SMALL_WH = 10

/**
 * Formats an amount of energy with a unit that keeps the number short.
 * @param energyWh Energy in watt hours.
 */
export function formatEnergy(energyWh: number): string {
    if (energyWh >= WATT_HOURS_PER_KILOWATT_HOUR) {
        const kilowattHours = energyWh / WATT_HOURS_PER_KILOWATT_HOUR
        const digits = kilowattHours >= LARGE_KWH ? 0 : kilowattHours >= MEDIUM_KWH ? 1 : 2
        return `${kilowattHours.toFixed(digits)} kWh`
    }
    return `${energyWh >= SMALL_WH ? Math.round(energyWh) : energyWh.toFixed(1)} Wh`
}

/**
 * Formats a cost in the currency of the tariff.
 * @param cost Cost, or `null` when it cannot be priced.
 * @param currency ISO 4217 code of the tariff, or `null` when no tariff is set.
 * @param locale Locale for the number format, the browser's by default.
 */
export function formatCost(cost: number | null, currency: string | null, locale?: string): string {
    if (cost === null || currency === null) return NO_VALUE
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(cost)
}

/** How completely a period is covered by readings. */
export type CoverageTone = 'complete' | 'partial' | 'none'

/** A short statement about the coverage of a period. */
export interface CoverageNotice {
    tone: CoverageTone
    label: string
}

/**
 * Describes the coverage of a period so an incomplete figure is never shown as complete.
 * @param totals Totals of the period.
 */
export function coverageNotice(totals: EnergyTotals): CoverageNotice {
    if (totals.coverage === null) return { tone: 'none', label: 'No readings yet' }
    if (!totals.partial) return { tone: 'complete', label: 'Complete' }
    return { tone: 'partial', label: `${Math.floor(totals.coverage * PERCENT)}% covered` }
}

/** What one tile of the cost card shows. */
export interface CostTile {
    value: string
    detail: string
    notice: CoverageNotice
    estimate: string | null
}

/**
 * Builds the text of one cost tile.
 * @param totals Totals of a day, a month or the account.
 * @param currency Currency of the tariff, or `null` when none is set.
 * @param locale Locale for the number format, the browser's by default.
 */
export function costTile(totals: EnergyTotals, currency: string | null, locale?: string): CostTile {
    const notice = coverageNotice(totals)
    const hasCost = totals.cost !== null && currency !== null
    const estimate =
        totals.estimatedFullCost !== null && currency !== null
            ? `≈ ${formatCost(totals.estimatedFullCost, currency, locale)} if fully covered (estimate)`
            : null
    const unpriced =
        currency !== null && totals.unpricedEnergyWh > 0 ? `${formatEnergy(totals.unpricedEnergyWh)} unpriced` : null
    const parts = [hasCost ? formatEnergy(totals.energyWh) : null, notice.label, unpriced]
    return {
        value: hasCost ? formatCost(totals.cost, currency, locale) : formatEnergy(totals.energyWh),
        detail: parts.filter((part): part is string => part !== null).join(' · '),
        notice,
        estimate,
    }
}

/**
 * Describes the power reading the energy is accounted from, including when it covers only part of the machine.
 * @param source Source reported by the server.
 */
export function sourceNotice(source: EnergySource): string {
    const parts = [`Source: ${source.label ?? source.key}`]
    if (source.completeness === 'partial') parts.push('partial reading, the machine may draw more')
    if (source.selection === 'manual') parts.push('chosen manually')
    return parts.join(' · ')
}

/**
 * The period that contains the end of the window, which is the running day or month.
 * @param periods Periods in ascending order.
 */
export function currentPeriod(periods: readonly EnergyPeriod[]): EnergyPeriod | undefined {
    return periods[periods.length - 1]
}

/** Values of the tariff form as the person typed them. */
export interface TariffFormValues {
    effectiveDate: string
    currency: string
    pricePerKwh: string
    billingTimeZone: string
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

function offsetAt(timeZone: string, instantMs: number): number {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
    }).formatToParts(new Date(instantMs))
    const part = (type: string) => Number(parts.find((candidate) => candidate.type === type)?.value)
    const wallMs = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'))
    return wallMs - Math.floor(instantMs / MS_PER_SECOND) * MS_PER_SECOND
}

/**
 * Finds the instant at which a calendar day begins in a time zone.
 * @param date Day as `YYYY-MM-DD`.
 * @param timeZone IANA time zone.
 * @returns The instant as an ISO string, or `null` when the date or the zone is not valid.
 */
export function startOfDayInstant(date: string, timeZone: string): string | null {
    const match = DATE_PATTERN.exec(date)
    if (!match) return null
    const wallMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    if (new Date(wallMs).toISOString().slice(0, 10) !== date) return null
    try {
        const before = offsetAt(timeZone, wallMs - MS_PER_DAY)
        const after = offsetAt(timeZone, wallMs + MS_PER_DAY)
        const candidates = [wallMs - before, wallMs - after].sort((a, b) => a - b)
        const instant = candidates.find((candidate) => offsetAt(timeZone, candidate) === wallMs - candidate)
        return new Date(instant ?? candidates[1]).toISOString()
    } catch {
        return null
    }
}

/** Result of reading the tariff form. */
export type TariffFormResult = { ok: true; value: EnergyTariffInput } | { ok: false; error: string }

/**
 * Reads the tariff form into a request body.
 * @param values What was typed into the form.
 */
export function tariffInputFromForm(values: TariffFormValues): TariffFormResult {
    const timeZone = values.billingTimeZone.trim()
    const effectiveFrom = startOfDayInstant(values.effectiveDate.trim(), timeZone)
    if (!effectiveFrom) return { ok: false, error: 'Enter a valid start date and billing time zone.' }
    const priceText = values.pricePerKwh.trim().replace(',', '.')
    const price = priceText === '' ? Number.NaN : Number(priceText)
    if (!(price >= ENERGY_MIN_PRICE_PER_KWH && price <= ENERGY_MAX_PRICE_PER_KWH)) {
        return {
            ok: false,
            error: `Enter a price per kWh between ${ENERGY_MIN_PRICE_PER_KWH} and ${ENERGY_MAX_PRICE_PER_KWH}.`,
        }
    }
    const parsed = EnergyTariffInputSchema.safeParse({
        effectiveFrom,
        currency: values.currency.trim().toUpperCase(),
        pricePerKwh: price,
        billingTimeZone: timeZone,
    })
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Check the tariff values.' }
    return { ok: true, value: parsed.data }
}

const DEFAULT_CURRENCY = 'EUR'

function dayInZone(instantMs: number, timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date(instantMs))
}

/**
 * Turns a stored tariff period back into form values, with the start shown as a day in the billing zone.
 * @param tariff Stored period.
 */
export function tariffToFormValues(tariff: EnergyTariff): TariffFormValues {
    return {
        effectiveDate: dayInZone(Date.parse(tariff.effectiveFrom), tariff.billingTimeZone),
        currency: tariff.currency,
        pricePerKwh: String(tariff.pricePerKwh),
        billingTimeZone: tariff.billingTimeZone,
    }
}

/**
 * Proposes the values of a new tariff period. The currency and the zone follow the latest existing period because all
 * periods of an account must share them.
 * @param tariffs Existing periods in ascending order.
 * @param nowMs Current time.
 * @param browserTimeZone Time zone of the browser, used when no period exists yet.
 */
export function defaultTariffForm(
    tariffs: readonly EnergyTariff[],
    nowMs: number,
    browserTimeZone: string,
): TariffFormValues {
    const latest = tariffs[tariffs.length - 1]
    const billingTimeZone = latest?.billingTimeZone ?? browserTimeZone
    return {
        effectiveDate: dayInZone(nowMs, billingTimeZone),
        currency: latest?.currency ?? DEFAULT_CURRENCY,
        pricePerKwh: '',
        billingTimeZone,
    }
}
