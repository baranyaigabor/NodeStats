import {
    computeSectionState,
    wholeSectionCapabilityOf,
    type NodeSection,
    type SectionCapability,
    type SectionValidation,
} from '@fullstack-starter/shared'
import { NO_REVOKED_CAPABILITIES } from './opt-in-gate.js'
import type { StoredSection } from './section-store.js'

/**
 * The view of an opt-in section whose capability the host policy switched off. It is `denied` with the reason
 * `capabilityMissing` and carries no value, whatever the stored row holds, so a revoked consent is never shown as data.
 */
function withheldSection(row: StoredSection, capability: SectionCapability): NodeSection {
    return {
        name: row.name,
        state: 'denied',
        reportedStatus: 'denied',
        validation: row.payload_kind,
        partial: false,
        receivedAt: row.received_at.toISOString(),
        sectionVersion: row.section_version,
        reason: 'capabilityMissing',
        capability,
    }
}

/**
 * The read model of a stored section, with its freshness computed at read time. The payload is only returned
 * while the section is `current` or `stale`: a `denied`, `unsupported` or `unknown` section carries no value. A section
 * whose opt-in capability is revoked is `denied` with the reason `capabilityMissing`, whatever it holds.
 *
 * @param row The stored section.
 * @param now The reference time in epoch milliseconds.
 * @param revoked The capabilities the policy of the node switched off.
 * @returns The section as the read API returns it.
 */
export function toNodeSection(
    row: StoredSection,
    now: number,
    revoked: ReadonlySet<SectionCapability> = NO_REVOKED_CAPABILITIES,
): NodeSection {
    const capability = wholeSectionCapabilityOf(row.name)
    if (capability && revoked.has(capability)) return withheldSection(row, capability)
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
