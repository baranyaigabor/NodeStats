/**
 * Status of one entry inside a section: an adapter, a battery, a chip domain or a source. The five hardware
 * statuses are the same words the section states use, so the badge of an entry reads like the badge of a
 * section. A missing status is "never reported", and a real zero is never inferred from a missing value.
 * @module
 */
import type { HardwareSourceStatus } from '@fullstack-starter/shared'
import type { SectionState } from '@/lib/monitor/sections/section-model'
import { describeState, type SectionStatusView } from './section-status-model'

const ENTRY_STATE: Record<HardwareSourceStatus, SectionState> = {
    ok: 'current',
    stale: 'stale',
    unknown: 'unknown',
    denied: 'denied',
    unsupported: 'unsupported',
}

/**
 * Maps the status of an entry to a section state.
 * @param status Status the host reported, `undefined` when it reported none.
 */
export function entryState(status: HardwareSourceStatus | undefined): SectionState {
    return status === undefined ? 'unknown' : ENTRY_STATE[status]
}

/**
 * Whether an entry carries values that may be shown.
 * @param status Status of the entry.
 */
export function entryHasValues(status: HardwareSourceStatus | undefined): boolean {
    const state = entryState(status)
    return state === 'current' || state === 'stale'
}

function asSentence(text: string): string {
    const capitalized = text.charAt(0).toUpperCase() + text.slice(1)
    return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`
}

/**
 * Describes the status of an entry for its badge.
 * @param status Status the host reported.
 * @param reason Short reason the host gave, which replaces the generic sentence of the state.
 * @param hint What enables the data, appended to a reason of a denied entry.
 */
export function describeEntryStatus(
    status: HardwareSourceStatus | undefined,
    reason?: string,
    hint?: string,
): SectionStatusView {
    const state = entryState(status)
    const detail = state === 'denied' && hint ? [reason && asSentence(reason), hint].filter(Boolean).join(' ') : reason
    return describeState(state, detail ? { detail } : {})
}
