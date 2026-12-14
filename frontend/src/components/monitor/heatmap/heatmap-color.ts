/**
 * Color scale of the per-core heatmap. Load runs from 0 to 100 percent along one hue whose lightness rises with
 * the value, so the scale stays readable in grayscale and for color-blind viewers. A missing measurement has no
 * color at all: callers draw their no-data pattern for `null`.
 * @module
 */

/** Lowest and highest load on the scale. */
export const HEAT_MIN = 0
export const HEAT_MAX = 100

/** Red, green and blue channels, each 0-255. */
export type Rgb = readonly [number, number, number]

interface HeatStop {
    readonly at: number
    readonly rgb: Rgb
}

/** Control points of the scale. Values between two stops are interpolated linearly per channel. */
export const HEAT_STOPS: readonly HeatStop[] = [
    { at: 0, rgb: [36, 38, 45] },
    { at: 20, rgb: [74, 52, 48] },
    { at: 40, rgb: [138, 74, 46] },
    { at: 60, rgb: [208, 98, 45] },
    { at: 80, rgb: [255, 130, 72] },
    { at: 100, rgb: [255, 225, 176] },
]

/** Background and stripe colors of cells without data. They differ clearly from the 0 percent color. */
export const NO_DATA_BACKGROUND = '#17181c'
export const NO_DATA_STRIPE = '#4b4c53'

const CHANNELS = 3

function interpolate(low: HeatStop, high: HeatStop, value: number): Rgb {
    const ratio = (value - low.at) / (high.at - low.at)
    const channels = Array.from({ length: CHANNELS }, (_, channel) =>
        Math.round(low.rgb[channel] + (high.rgb[channel] - low.rgb[channel]) * ratio),
    )
    return [channels[0], channels[1], channels[2]]
}

/**
 * Maps a load to its color. Values outside 0-100 are clamped, because a counter glitch must not leave the
 * scale; a value that is not a finite number has no color.
 * @param value Load in percent, or `null` when there is no measurement.
 * @returns The color, or `null` for missing data.
 */
export function heatRgb(value: number | null | undefined): Rgb | null {
    if (value === null || value === undefined || !Number.isFinite(value)) return null
    const clamped = Math.min(HEAT_MAX, Math.max(HEAT_MIN, value))
    const upper = HEAT_STOPS.findIndex((stop) => stop.at >= clamped)
    if (upper <= 0) return HEAT_STOPS[0].rgb
    return interpolate(HEAT_STOPS[upper - 1], HEAT_STOPS[upper], clamped)
}

/**
 * Formats a color for CSS and canvas.
 * @param rgb Color channels.
 */
export function cssColor(rgb: Rgb): string {
    return `rgb(${rgb[0]} ${rgb[1]} ${rgb[2]})`
}

/**
 * Maps a load to a CSS color.
 * @param value Load in percent, or `null` when there is no measurement.
 * @returns The CSS color, or `null` for missing data.
 */
export function heatColor(value: number | null | undefined): string | null {
    const rgb = heatRgb(value)
    return rgb ? cssColor(rgb) : null
}

/** CSS gradient of the whole scale, used by the legend. */
export function heatGradient(): string {
    return `linear-gradient(90deg, ${HEAT_STOPS.map((stop) => `${cssColor(stop.rgb)} ${stop.at}%`).join(', ')})`
}

const LIGHT_TEXT = '#f5f5f6'
const DARK_TEXT = '#17181c'
const RED_WEIGHT = 0.2126
const GREEN_WEIGHT = 0.7152
const BLUE_WEIGHT = 0.0722
const LIGHT_BACKGROUND_THRESHOLD = 140

/**
 * Picks the text color that stays readable on top of a heat color.
 * @param value Load in percent, or `null` for a cell without data.
 */
export function heatTextColor(value: number | null | undefined): string {
    const rgb = heatRgb(value)
    if (!rgb) return LIGHT_TEXT
    const lightness = rgb[0] * RED_WEIGHT + rgb[1] * GREEN_WEIGHT + rgb[2] * BLUE_WEIGHT
    return lightness > LIGHT_BACKGROUND_THRESHOLD ? DARK_TEXT : LIGHT_TEXT
}
