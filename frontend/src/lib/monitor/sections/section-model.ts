/**
 * Client model of an agent section as the section API returns it. The model keeps the four states a reader
 * must never mix up apart: a section that was never reported (`unknown`), one whose value is old (`stale`), one
 * the host policy does not share (`denied`) and one the platform does not have (`unsupported`). A real zero
 * stays inside the payload; only these states say that a value is missing.
 * @module
 */
import type { SectionTier } from '@fullstack-starter/shared'

/** Freshness states the server computes for a section on every read. */
export const SECTION_STATES = ['current', 'stale', 'unknown', 'denied', 'unsupported'] as const

/** One freshness state of a section. */
export type SectionState = (typeof SECTION_STATES)[number]

/** Freshness states in which a section carries a payload that may be shown. */
export const DATA_STATES: readonly SectionState[] = ['current', 'stale']

/** Latest value of one section of a node together with the metadata the server computed for it. */
export interface NodeSection<Payload = unknown> {
    /** Camel case name of the section, for example `cpuTopology`. */
    readonly name: string
    /** Freshness the server computed when the section was read. */
    readonly freshness: SectionState
    /** Whether the payload is a bounded part of the whole. A missing entry is then never read as gone. */
    readonly partial: boolean
    /** Cadence family of the agent that collects the section. */
    readonly tier?: SectionTier
    /** Time the agent collected the value, as an ISO 8601 string. Absent when the section never reported. */
    readonly collectedAt?: string
    /** Time the server stored the value, as an ISO 8601 string. */
    readonly receivedAt?: string
    /** Interval in which the agent refreshes the section. */
    readonly intervalMs?: number
    /** Payload fields of the section. Only present while the freshness is `current` or `stale`. */
    readonly payload?: Payload
}

/** What the last successful read of a section resource says about how long it can be trusted. */
export interface SectionObservation {
    /** Time the response arrived, in epoch milliseconds. */
    readonly fetchedAt: number
    /** Time after which an unrefreshed response no longer counts as current, in epoch milliseconds. */
    readonly validUntil: number
    /** Message of the refresh that failed after this response, when the last refresh failed. */
    readonly failure?: string
}

/**
 * Source of section data. The HTTP transport reads the section API; tests and previews plug in a fixture
 * transport behind the same hooks.
 */
export interface SectionTransport {
    /**
     * Reads the latest value of every section a node has reported.
     * @param nodeId Node whose sections are read.
     * @param signal Cancels the read.
     */
    list(nodeId: string, signal: AbortSignal): Promise<readonly NodeSection[]>
    /**
     * Reads the latest value of one section. A section that never reported is returned as `unknown`.
     * @param nodeId Node whose section is read.
     * @param name Name of the section.
     * @param signal Cancels the read.
     */
    read(nodeId: string, name: string, signal: AbortSignal): Promise<NodeSection>
}

/**
 * Builds the section that stands for "the host never reported this".
 * @param name Name of the section.
 */
export function unknownSection(name: string): NodeSection {
    return { name, freshness: 'unknown', partial: false }
}

/**
 * Whether a section carries a payload that may be shown.
 * @param section Section to inspect.
 */
export function hasSectionData(section: NodeSection): boolean {
    return DATA_STATES.includes(section.freshness) && section.payload !== undefined
}
