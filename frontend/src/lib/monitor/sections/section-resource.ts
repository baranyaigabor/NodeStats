/**
 * Read models the section hooks return. They turn the state of a poller into what a panel needs: the last
 * good answer, how long it can be trusted and the message of a failed refresh.
 * @module
 */
import { validityWindowMs } from './section-freshness'
import type { PollState } from './section-poller'
import { unknownSection, type NodeSection, type SectionObservation } from './section-model'

/** Loading state of a section resource. A refresh that fails keeps the last answer and stays `ready`. */
export type SectionResourceStatus = 'loading' | 'ready' | 'error'

/** What `useNodeSection` returns. */
export interface SectionResource {
    readonly status: SectionResourceStatus
    /** Latest answer. `undefined` until the first read completes. */
    readonly section?: NodeSection
    /** Facts about the last read, for `freshnessAt`. */
    readonly observation?: SectionObservation
    /** Message of the failed read that left no answer to show. */
    readonly error?: string
}

/** What `useNodeSections` returns. */
export interface SectionsResource {
    readonly status: SectionResourceStatus
    readonly sections: readonly NodeSection[]
    readonly observation?: SectionObservation
    readonly error?: string
}

function observationOf<Value>(state: Extract<PollState<Value>, { status: 'ready' }>): SectionObservation {
    const { fetchedAt, delayMs } = state.last
    return { fetchedAt, validUntil: fetchedAt + validityWindowMs(delayMs), failure: state.failure }
}

/**
 * Reads the state of a single section poller.
 * @param state State of the poller.
 */
export function toSectionResource(state: PollState<NodeSection>): SectionResource {
    switch (state.status) {
        case 'loading':
            return { status: 'loading' }
        case 'error':
            return { status: 'error', error: state.message }
        case 'ready':
            return { status: 'ready', section: state.last.value, observation: observationOf(state) }
        default: {
            const unreachable: never = state
            return unreachable
        }
    }
}

/**
 * Reads the state of the poller of all sections of a node.
 * @param state State of the poller.
 */
export function toSectionsResource(state: PollState<readonly NodeSection[]>): SectionsResource {
    switch (state.status) {
        case 'loading':
            return { status: 'loading', sections: [] }
        case 'error':
            return { status: 'error', sections: [], error: state.message }
        case 'ready':
            return { status: 'ready', sections: state.last.value, observation: observationOf(state) }
        default: {
            const unreachable: never = state
            return unreachable
        }
    }
}

/**
 * Finds a section in the list of a node. A section the node did not report reads as `unknown`, so a panel
 * never has to tell "missing" from "never reported".
 * @param sections Sections of the node.
 * @param name Name of the wanted section.
 */
export function sectionByName(sections: readonly NodeSection[], name: string): NodeSection {
    return sections.find((section) => section.name === name) ?? unknownSection(name)
}
