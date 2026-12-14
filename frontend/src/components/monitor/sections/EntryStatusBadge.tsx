import type { HardwareSourceStatus } from '@fullstack-starter/shared'
import { describeEntryStatus } from './entry-status'
import SectionStatusBadge from './SectionStatusBadge'

/**
 * Badge with the status of one entry of a section. An entry that is fine shows no badge, so a healthy panel
 * stays quiet and every other state is spelled out.
 * @param props.status Status the host reported for the entry.
 * @param props.reason Short reason the host gave.
 * @param props.hint What enables the data, shown for a denied entry.
 * @param props.always Shows the badge of a healthy entry as well.
 */
export default function EntryStatusBadge({
    status,
    reason,
    hint,
    always = false,
}: {
    status: HardwareSourceStatus | undefined
    reason?: string
    hint?: string
    always?: boolean
}) {
    if (status === 'ok' && !always) return null
    return <SectionStatusBadge status={describeEntryStatus(status, reason, hint)} />
}
