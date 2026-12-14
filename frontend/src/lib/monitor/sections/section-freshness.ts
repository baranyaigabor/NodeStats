/**
 * Freshness and polling cadence rules of section data. The server computes the freshness of a section on
 * every read; the client only downgrades a `current` section to `stale` when the answer it holds is too old to
 * be trusted, and it never invents a value.
 * @module
 */
import type { NodeSection, SectionState, SectionObservation } from './section-model'

/** A value that missed this many of its own refresh intervals is stale. It matches the server rule. */
export const SECTION_STALE_FACTOR = 3

/** Fastest cadence at which section data is polled, whatever the node refresh interval is. */
export const MIN_SECTION_POLL_MS = 1_000

/** Cadence while no section of the resource has data, so a host that reports nothing is not polled hard. */
export const IDLE_SECTION_POLL_MS = 30_000

/** Slowest cadence derived from the refresh interval of the sections themselves. */
export const MAX_CADENCE_POLL_MS = 60_000

/** Longest wait between two attempts after repeated failures. */
export const MAX_BACKOFF_POLL_MS = 60_000

const BACKOFF_FACTOR = 2

/**
 * Age of the value a section holds.
 * @param section Section to inspect.
 * @param nowMs Current time in epoch milliseconds.
 * @returns Age in milliseconds, or `undefined` when the section carries no collection time.
 */
export function sectionAgeMs(section: NodeSection, nowMs: number): number | undefined {
    if (section.collectedAt === undefined) return undefined
    const collected = Date.parse(section.collectedAt)
    return Number.isFinite(collected) ? Math.max(0, nowMs - collected) : undefined
}

function missedOwnSchedule(section: NodeSection, nowMs: number): boolean {
    const age = sectionAgeMs(section, nowMs)
    return age !== undefined && section.intervalMs !== undefined && age > SECTION_STALE_FACTOR * section.intervalMs
}

function missedRefresh(observation: SectionObservation | undefined, nowMs: number): boolean {
    return observation?.failure !== undefined && nowMs > observation.validUntil
}

/**
 * Freshness a reader should act on at a given time. A `current` section turns `stale` when it missed three of
 * its own intervals, or when refreshing it failed and the last answer is older than its validity. Every other
 * state is kept as the server reported it.
 * @param section Section to judge.
 * @param nowMs Current time in epoch milliseconds.
 * @param observation Facts about the last read of the section, when it was read by a polling hook.
 */
export function freshnessAt(section: NodeSection, nowMs: number, observation?: SectionObservation): SectionState {
    if (section.freshness !== 'current') return section.freshness
    return missedOwnSchedule(section, nowMs) || missedRefresh(observation, nowMs) ? 'stale' : 'current'
}

/**
 * Time a response counts as current without a new one.
 * @param delayMs Delay until the next refresh.
 */
export function validityWindowMs(delayMs: number): number {
    return SECTION_STALE_FACTOR * delayMs
}

function sectionCadenceMs(sections: readonly NodeSection[]): number | undefined {
    const cadences = sections.flatMap(({ freshness, intervalMs }) =>
        freshness === 'current' && intervalMs !== undefined ? [intervalMs] : [],
    )
    return cadences.length > 0 ? Math.min(...cadences) : undefined
}

/**
 * Delay until the next read of a polled resource. It follows the refresh interval of the visible node, never
 * goes below `MIN_SECTION_POLL_MS`, relaxes to the cadence of the sections when they refresh more slowly and
 * idles while no section has data.
 * @param refreshMs Refresh interval of the visible node.
 * @param sections Sections the last read returned.
 */
export function pollDelayMs(refreshMs: number, sections: readonly NodeSection[]): number {
    const base = Math.max(refreshMs, MIN_SECTION_POLL_MS)
    if (!sections.some(({ freshness }) => freshness === 'current' || freshness === 'stale')) {
        return Math.max(base, IDLE_SECTION_POLL_MS)
    }
    const cadence = sectionCadenceMs(sections)
    return cadence === undefined ? base : Math.max(base, Math.min(cadence, MAX_CADENCE_POLL_MS))
}

/**
 * Delay until the next attempt after failed reads. It doubles with every failure and stops at the cap.
 * @param baseMs Delay of a healthy read.
 * @param failures Number of failed reads in a row, at least one.
 */
export function backoffDelayMs(baseMs: number, failures: number): number {
    const steps = Math.max(0, failures - 1)
    return Math.min(MAX_BACKOFF_POLL_MS, baseMs * BACKOFF_FACTOR ** steps)
}
