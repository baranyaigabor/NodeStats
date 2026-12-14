import { colors } from '../data'

/** Fill patterns of the swatches. They carry the identity of a tile next to its color and its label. */
export const SWATCH_PATTERNS = [
    'solid',
    'diagonal',
    'dots',
    'horizontal',
    'vertical',
    'cross',
    'backslash',
    'grid',
] as const

/** One pattern of a swatch. */
export type SwatchPattern = (typeof SWATCH_PATTERNS)[number]

/** Color and pattern that identify one category. */
export interface Swatch {
    readonly color: string
    readonly pattern: SwatchPattern
}

/** Swatches in the order categories receive them. No two share both color and pattern. */
export const SWATCHES: readonly Swatch[] = [
    { color: colors.memory, pattern: 'solid' },
    { color: colors.network, pattern: 'diagonal' },
    { color: colors.power, pattern: 'dots' },
    { color: colors.gpu, pattern: 'horizontal' },
    { color: colors.storage, pattern: 'vertical' },
    { color: colors.cpu, pattern: 'cross' },
    { color: colors.system, pattern: 'backslash' },
    { color: colors.temperature, pattern: 'grid' },
]

const PATTERN_INK = 'rgba(20, 21, 24, 0.55)'
const PATTERN_SIZE = 8

/**
 * Picks the swatch of the n-th category. Categories beyond the last swatch start over.
 * @param index Zero based position of the category.
 */
export function swatchAt(index: number): Swatch {
    return SWATCHES[((index % SWATCHES.length) + SWATCHES.length) % SWATCHES.length]!
}

/**
 * Builds the id of a pattern, so several charts on one page never share definitions.
 * @param prefix Prefix unique to the chart.
 * @param pattern Pattern to address.
 */
export function patternId(prefix: string, pattern: SwatchPattern): string {
    return `${prefix}-${pattern}`
}

function PatternShapes({ pattern }: { pattern: SwatchPattern }) {
    const size = PATTERN_SIZE
    const stroke = { stroke: PATTERN_INK, strokeWidth: 1.5 }
    switch (pattern) {
        case 'solid':
            return null
        case 'diagonal':
            return <path d={`M0 ${size} L${size} 0`} {...stroke} />
        case 'backslash':
            return <path d={`M0 0 L${size} ${size}`} {...stroke} />
        case 'horizontal':
            return <path d={`M0 ${size / 2} H${size}`} {...stroke} />
        case 'vertical':
            return <path d={`M${size / 2} 0 V${size}`} {...stroke} />
        case 'cross':
            return <path d={`M0 0 L${size} ${size} M0 ${size} L${size} 0`} {...stroke} />
        case 'grid':
            return <path d={`M0 ${size / 2} H${size} M${size / 2} 0 V${size}`} {...stroke} />
        case 'dots':
            return <circle cx={size / 2} cy={size / 2} r={1.4} fill={PATTERN_INK} />
        default: {
            const unreachable: never = pattern
            return unreachable
        }
    }
}

/**
 * Pattern definitions every chart and legend swatch of one prefix refers to. It occupies no space.
 * @param props.prefix Prefix unique to the chart.
 */
export function SwatchDefinitions({ prefix }: { prefix: string }) {
    return (
        <svg width='0' height='0' aria-hidden='true' focusable='false' className='swatch-definitions'>
            <defs>
                {SWATCH_PATTERNS.map((pattern) => (
                    <pattern
                        key={pattern}
                        id={patternId(prefix, pattern)}
                        width={PATTERN_SIZE}
                        height={PATTERN_SIZE}
                        patternUnits='userSpaceOnUse'
                    >
                        <PatternShapes pattern={pattern} />
                    </pattern>
                ))}
            </defs>
        </svg>
    )
}

/**
 * Small square that shows the color and the pattern of a category in a legend.
 * @param props.prefix Prefix of the definitions the chart provides.
 * @param props.swatch Color and pattern of the category.
 */
export function SwatchIcon({ prefix, swatch }: { prefix: string; swatch: Swatch }) {
    return (
        <svg className='swatch-icon' width='16' height='16' aria-hidden='true' focusable='false'>
            <rect width='16' height='16' rx='3' fill={swatch.color} />
            <rect width='16' height='16' rx='3' fill={`url(#${patternId(prefix, swatch.pattern)})`} />
        </svg>
    )
}
