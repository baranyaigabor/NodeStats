const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

/** Formats a duration the way people read it: `45 s`, `2 min 5 s`. */
export function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000))
    if (seconds < 60) return `${seconds} s`
    const rest = seconds % 60
    return rest === 0 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 60)} min ${rest} s`
}

/** Formats a byte count in binary units. */
export function formatBytes(bytes: number): string {
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < UNITS.length - 1) {
        value /= 1024
        unit += 1
    }
    const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2
    return `${Number(value.toFixed(digits))} ${UNITS[unit]}`
}
