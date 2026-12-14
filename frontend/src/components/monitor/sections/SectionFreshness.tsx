import { formatAge, type SectionStatusView } from './section-status-model'
import SectionStatusBadge from './SectionStatusBadge'
import './sections.css'

function ageLabel(status: SectionStatusView, ageMs: number | undefined): string | undefined {
    if (ageMs === undefined) return undefined
    if (status.state === 'current') return `Updated ${formatAge(ageMs)}`
    if (status.state === 'stale') return `Last updated ${formatAge(ageMs)}`
    return undefined
}

/**
 * State of a section with the age of its value: the status badge, and for a section that has data the time it
 * was last updated. A section that never reported, is denied or is not available shows only its badge, because
 * it has no value to date.
 * @param props.status How the state is described, from `describeSection` or `summarizePanel`.
 * @param props.ageMs Age of the value in milliseconds.
 */
export default function SectionFreshness({ status, ageMs }: { status: SectionStatusView; ageMs?: number }) {
    const age = ageLabel(status, ageMs)
    return (
        <span className='section-freshness'>
            <SectionStatusBadge status={status} />
            {age && <span className='section-age'>{age}</span>}
        </span>
    )
}
