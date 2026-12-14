/**
 * Wording for the state of one data source inside a section. A section can be current while one of its sources is
 * not: the socket table was unreadable, the journal is not accessible, a VPN client is missing. The states stay
 * apart, so unknown, stale, denied and unsupported are never shown as an empty result or as zero.
 * @module
 */
import type { SectionStatus } from '@fullstack-starter/shared'

/** Visual weight of a source note. */
export type SourceTone = 'info' | 'warn' | 'danger'

/** Headline and sentence for a source that does not deliver data. */
export interface SourceNote {
    readonly tone: SourceTone
    readonly title: string
    readonly detail: string
}

/**
 * Describes the state of a data source.
 * @param status State the agent reported for the source.
 * @param subject Noun phrase of the source, for example `Login events`.
 * @returns The note, or `undefined` when the source is `ok`.
 */
export function describeSourceStatus(status: SectionStatus, subject: string): SourceNote | undefined {
    switch (status) {
        case 'ok':
            return undefined
        case 'stale':
            return {
                tone: 'warn',
                title: `${subject} could not be refreshed`,
                detail: 'The agent kept the last value it read. Treat it as older than the interval says.',
            }
        case 'unknown':
            return {
                tone: 'info',
                title: `${subject} could not be determined`,
                detail: 'The agent could not tell. This is not the same as none: an empty list would be reported as a count of zero.',
            }
        case 'denied':
            return {
                tone: 'danger',
                title: `${subject} is not readable`,
                detail: 'The agent has no permission to read this source. Run it with access to the source or leave the data out.',
            }
        case 'unsupported':
            return {
                tone: 'info',
                title: `${subject} is not available on this platform`,
                detail: 'This source does not exist here, so nothing is missing.',
            }
        default: {
            const unreachable: never = status
            return unreachable
        }
    }
}
