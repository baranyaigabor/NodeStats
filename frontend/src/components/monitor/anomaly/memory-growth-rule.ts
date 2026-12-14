import {
    MEMORY_GROWTH_DEFAULTS,
    MEMORY_GROWTH_LIMITS,
    type MemoryGrowthConfig,
    type MemoryGrowthConfigInput,
} from '@fullstack-starter/shared'

const BYTES_PER_MEBIBYTE = 1024 ** 2
const PERCENT = 100

/** Name of the rule template and of the rule family in the alert UI. */
export const MEMORY_GROWTH_RULE_NAME = 'Sustained memory growth'

/** One number of the rule as the editor shows it, with the conversion between the editor and the stored unit. */
export type MemoryGrowthField = {
    key: keyof Omit<MemoryGrowthConfig, 'enabled' | 'noData'>
    label: string
    min: number
    max: number
    suffix: string
    read: (config: MemoryGrowthConfig) => number
    write: (value: number) => MemoryGrowthConfigInput
}

const growthLimits = MEMORY_GROWTH_LIMITS.minGrowthBytesPerHour

/** Numbers of the rule in the order the editor lists them. */
export const MEMORY_GROWTH_FIELDS: readonly MemoryGrowthField[] = [
    {
        key: 'windowHours',
        label: 'Regression window',
        min: MEMORY_GROWTH_LIMITS.windowHours.min,
        max: MEMORY_GROWTH_LIMITS.windowHours.max,
        suffix: ' h',
        read: (config) => config.windowHours,
        write: (windowHours) => ({ windowHours }),
    },
    {
        key: 'minGrowthBytesPerHour',
        label: 'Minimum growth',
        min: Math.ceil(growthLimits.min / BYTES_PER_MEBIBYTE),
        max: Math.floor(growthLimits.max / BYTES_PER_MEBIBYTE),
        suffix: ' MiB/h',
        read: (config) => Math.round(config.minGrowthBytesPerHour / BYTES_PER_MEBIBYTE),
        write: (mebibytes) => ({ minGrowthBytesPerHour: mebibytes * BYTES_PER_MEBIBYTE }),
    },
    {
        key: 'minRSquared',
        label: 'Minimum fit quality (R²)',
        min: Math.round(MEMORY_GROWTH_LIMITS.minRSquared.min * PERCENT),
        max: Math.round(MEMORY_GROWTH_LIMITS.minRSquared.max * PERCENT),
        suffix: '%',
        read: (config) => Math.round(config.minRSquared * PERCENT),
        write: (percent) => ({ minRSquared: percent / PERCENT }),
    },
    {
        key: 'minSamples',
        label: 'Minimum samples in the window',
        min: MEMORY_GROWTH_LIMITS.minSamples.min,
        max: MEMORY_GROWTH_LIMITS.minSamples.max,
        suffix: '',
        read: (config) => config.minSamples,
        write: (minSamples) => ({ minSamples }),
    },
    {
        key: 'minCoverage',
        label: 'Minimum window coverage',
        min: Math.round(MEMORY_GROWTH_LIMITS.minCoverage.min * PERCENT),
        max: Math.round(MEMORY_GROWTH_LIMITS.minCoverage.max * PERCENT),
        suffix: '%',
        read: (config) => Math.round(config.minCoverage * PERCENT),
        write: (percent) => ({ minCoverage: percent / PERCENT }),
    },
    {
        key: 'confirmMinutes',
        label: 'Growth must persist for',
        min: MEMORY_GROWTH_LIMITS.confirmMinutes.min,
        max: MEMORY_GROWTH_LIMITS.confirmMinutes.max,
        suffix: ' min',
        read: (config) => config.confirmMinutes,
        write: (confirmMinutes) => ({ confirmMinutes }),
    },
]

/** Settings of the rule template: every default of the plan, with the rule switched on. */
export const MEMORY_GROWTH_TEMPLATE: MemoryGrowthConfig = { ...MEMORY_GROWTH_DEFAULTS, enabled: true }
