/**
 * Formats a database timestamp as ISO text.
 * @param value Date from the driver.
 */
export function toIso(value: Date): string {
    return value.toISOString()
}

/**
 * Formats an optional database timestamp as ISO text.
 * @param value Date from the driver, or null.
 */
export function toIsoOrNull(value: Date | null): string | null {
    return value === null ? null : value.toISOString()
}
