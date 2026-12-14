/**
 * Formatting shared by the hardware panels. A missing value always renders as the placeholder, a reported zero
 * renders as zero, and units are spelled the same way in every panel.
 * @module
 */
import { fmt } from '../data'
import { MISSING_VALUE, formatSectionValue } from '../sections/section-status-model'

const MINUTES_PER_HOUR = 60
const SECONDS_PER_MINUTE = 60

/** One labelled figure of a panel. */
export interface Stat {
    readonly label: string
    readonly value: string
    /** Short sentence under the value. */
    readonly note?: string
}

/** Smallest power that is shown as a number. A smaller positive power is not rounded down to zero. */
const SMALLEST_SHOWN_WATTS = 0.01

/**
 * Formats a power in watts. A positive power below the display precision reads as such, because a real
 * reading must not look like zero.
 * @param watts Power the host reported, `undefined` when it did not.
 */
export function formatWatts(watts: number | undefined): string {
    if (watts !== undefined && watts > 0 && watts < SMALLEST_SHOWN_WATTS) return `<${SMALLEST_SHOWN_WATTS} W`
    return formatSectionValue(watts, 'W')
}

/**
 * Formats an energy in watt hours.
 * @param wattHours Energy the host reported.
 */
export function formatWattHours(wattHours: number | undefined): string {
    return formatSectionValue(wattHours, 'Wh')
}

/**
 * Formats a share in percent.
 * @param percent Share the host reported.
 */
export function formatPercentage(percent: number | undefined): string {
    return formatSectionValue(percent, '%').replace(' %', '%')
}

/**
 * Formats a size in bytes with the binary unit prefixes the rest of the workspace uses.
 * @param bytes Size the host reported.
 */
export function formatBytes(bytes: number | undefined): string {
    return bytes === undefined ? MISSING_VALUE : fmt(bytes, 'B')
}

/**
 * Formats a number of whole minutes as hours and minutes.
 * @param minutes Duration the host reported.
 */
export function formatMinutes(minutes: number | undefined): string {
    if (minutes === undefined) return MISSING_VALUE
    const hours = Math.floor(minutes / MINUTES_PER_HOUR)
    const rest = minutes % MINUTES_PER_HOUR
    if (hours === 0) return `${rest} min`
    return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/**
 * Formats a number of seconds as hours and minutes, rounded down to whole minutes.
 * @param seconds Duration the host reported.
 */
export function formatSeconds(seconds: number | undefined): string {
    if (seconds === undefined) return MISSING_VALUE
    if (seconds < SECONDS_PER_MINUTE) return `${seconds} s`
    return formatMinutes(Math.floor(seconds / SECONDS_PER_MINUTE))
}

/**
 * Formats a temperature in degrees Celsius.
 * @param celsius Temperature the host reported.
 */
export function formatCelsius(celsius: number | undefined): string {
    return formatSectionValue(celsius, '°C')
}

/**
 * Formats a clock speed.
 * @param megahertz Clock the host reported.
 */
export function formatMegahertz(megahertz: number | undefined): string {
    return formatSectionValue(megahertz, 'MHz')
}

/**
 * Formats an electric potential.
 * @param volts Voltage the host reported.
 */
export function formatVolts(volts: number | undefined): string {
    return formatSectionValue(volts, 'V')
}

/**
 * Drops the figures that are missing, so a panel lists only what the host reported.
 * @param stats Figures in display order, a missing one marked by `undefined`.
 */
export function reported(stats: readonly (Stat | undefined)[]): Stat[] {
    return stats.filter((stat): stat is Stat => stat !== undefined)
}
