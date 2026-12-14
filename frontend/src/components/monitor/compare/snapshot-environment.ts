import { version } from '../../../../package.json'
import type { SnapshotZone } from './snapshot-builder'

/** Version of the web application that produced a snapshot. */
export const APP_VERSION: string = version

const FALLBACK_ZONE = 'UTC'

/**
 * Describes the time zone the person exporting works in.
 * @param now Moment of the export, used for the current UTC offset.
 */
export function currentZone(now: Date): SnapshotZone {
    const name = Intl.DateTimeFormat().resolvedOptions().timeZone
    return { name: name || FALLBACK_ZONE, offsetMinutes: -now.getTimezoneOffset() }
}
