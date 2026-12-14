/**
 * Levels of a usage against its limit, shared by the panels that draw bars (memory pools of a GPU, inodes and
 * file descriptors). The level is always worded next to the number, so it never relies on color alone.
 * @module
 */

/** Usage in percent from which a limit is called high. */
export const HIGH_USAGE_PERCENT = 90

/** Usage in percent from which a limit is called elevated. */
export const ELEVATED_USAGE_PERCENT = 75

/** How close a usage is to its limit. */
export type UsageLevel = 'normal' | 'elevated' | 'high' | 'unknown'

/**
 * Judges a usage against its limit.
 * @param percent Usage in percent, `undefined` when the limit is not known.
 */
export function usageLevel(percent: number | undefined): UsageLevel {
    if (percent === undefined) return 'unknown'
    if (percent >= HIGH_USAGE_PERCENT) return 'high'
    return percent >= ELEVATED_USAGE_PERCENT ? 'elevated' : 'normal'
}

/**
 * Words a level for the text next to a bar. A normal level needs no words.
 * @param level Level of the usage.
 */
export function usageLevelLabel(level: UsageLevel): string | undefined {
    switch (level) {
        case 'high':
            return 'High'
        case 'elevated':
            return 'Elevated'
        case 'normal':
        case 'unknown':
            return undefined
        default: {
            const unreachable: never = level
            return unreachable
        }
    }
}
