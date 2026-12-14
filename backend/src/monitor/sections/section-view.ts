import { computeSectionState, type NodeSection, type SectionValidation } from '@fullstack-starter/shared'
import type { StoredSection } from './section-store.js'

/**
 * The read model of a stored section, with its freshness computed at read time. The payload is only returned
 * while the section is `current` or `stale`: a `denied`, `unsupported` or `unknown` section carries no value.
 *
 * @param row The stored section.
 * @param now The reference time in epoch milliseconds.
 * @returns The section as the read API returns it.
 */
export function toNodeSection(row: StoredSection, now: number): NodeSection {
    const state = computeSectionState(
        { status: row.status, collectedAt: row.collected_at, intervalMs: row.interval_ms, tier: row.tier },
        now,
    )
    return {
        name: row.name,
        state,
        reportedStatus: row.status,
        validation: row.payload_kind,
        ...(row.payload && (state === 'current' || state === 'stale') ? { payload: row.payload } : {}),
        ...(row.tier ? { tier: row.tier } : {}),
        ...(row.collected_at ? { collectedAt: row.collected_at.toISOString() } : {}),
        ...(row.interval_ms ? { intervalMs: row.interval_ms } : {}),
        partial: row.partial,
        receivedAt: row.received_at.toISOString(),
        sectionVersion: row.section_version,
    }
}

/**
 * The view of a section the node never reported. It is `unknown` and carries no value, so a missing section is
 * never read as a zero.
 *
 * @param name The section name.
 * @param validation Whether a validator is registered for the name.
 * @returns The placeholder view.
 */
export function unreportedSection(name: string, validation: SectionValidation): NodeSection {
    return { name, state: 'unknown', reportedStatus: 'unknown', validation, partial: false, sectionVersion: 1 }
}
