/**
 * View model of the `powerSources` section for the power source row of the energy card. The agent names the
 * source energy is accumulated from and lists every reading it saw. Readings that overlap measure the same
 * energy, so they are listed side by side and never added together, and a source that covers only part of the
 * machine is worded as partial.
 * @module
 */
import type { z } from 'zod'
import { PowerSourcesPayloadSchema, type PowerKind } from '@fullstack-starter/shared'
import { formatSectionValue } from '../sections/section-status-model'

/** Name of the section the agent reports the power sources in. */
export const POWER_SOURCES_SECTION = 'powerSources'

/** Payload of the `powerSources` section. */
export type PowerSourcesPayload = z.infer<typeof PowerSourcesPayloadSchema>

/** Schema that reads the payload of the section. */
export const POWER_SOURCES_SCHEMA = PowerSourcesPayloadSchema

const KIND_LABELS: Record<PowerKind, string> = {
    system: 'Whole system',
    package: 'CPU package',
    cpu: 'CPU',
    gpu: 'GPU',
    battery: 'Battery',
    memory: 'Memory',
    other: 'Other',
}

const OVERLAP_WARNING =
    'Readings marked as overlapping measure the same energy. They are shown separately and never added together.'
const PARTIAL_COVERAGE =
    'Partial: this source measures only part of the machine, so the energy and the cost can be understated.'
const SYSTEM_COVERAGE = 'This source measures the whole machine.'
const NO_DESIGNATED = 'No power source is designated for this node, so its energy use is not accumulated.'

/** The source energy is accumulated from. */
export interface DesignatedSourceView {
    readonly label: string
    readonly kindLabel: string
    readonly watts: string
    readonly coverage: 'system' | 'partial'
    readonly coverageNote: string
}

/** One reading of the node. */
export interface PowerReadingView {
    readonly key: string
    readonly label: string
    readonly kindLabel: string
    readonly watts: string
    readonly overlap: boolean
    readonly designated: boolean
}

/** A source the host looked for and could not read. */
export interface UnavailableSourceView {
    readonly key: string
    readonly label: string
    readonly reason?: string
}

/** Everything the power source row shows. */
export interface PowerSourceView {
    readonly designated?: DesignatedSourceView
    readonly designatedNote?: string
    readonly readings: readonly PowerReadingView[]
    /** Present when readings overlap, so no one adds them up. */
    readonly overlapWarning?: string
    readonly unavailable: readonly UnavailableSourceView[]
    readonly truncated: boolean
    readonly observedAt: string
}

/**
 * Describes a kind of power reading.
 * @param kind Kind the host reported.
 */
export function powerKindLabel(kind: PowerKind): string {
    return KIND_LABELS[kind]
}

function designatedView(payload: PowerSourcesPayload): DesignatedSourceView | undefined {
    const { designated } = payload
    if (!designated) return undefined
    return {
        label: designated.label,
        kindLabel: powerKindLabel(designated.kind),
        watts: formatSectionValue(designated.watts, 'W'),
        coverage: designated.coverage,
        coverageNote: designated.coverage === 'partial' ? PARTIAL_COVERAGE : SYSTEM_COVERAGE,
    }
}

function readingViews(payload: PowerSourcesPayload): PowerReadingView[] {
    return payload.sources.map((source) => ({
        key: source.key,
        label: source.label,
        kindLabel: powerKindLabel(source.kind),
        watts: formatSectionValue(source.watts, 'W'),
        overlap: source.overlap,
        designated: source.key === payload.designated?.key,
    }))
}

/**
 * Builds the view of the power sources.
 * @param payload Payload of the section.
 */
export function buildPowerSourceView(payload: PowerSourcesPayload): PowerSourceView {
    const readings = readingViews(payload)
    const designated = designatedView(payload)
    return {
        designated,
        designatedNote: designated ? undefined : NO_DESIGNATED,
        readings,
        overlapWarning: readings.some(({ overlap }) => overlap) ? OVERLAP_WARNING : undefined,
        unavailable: (payload.unavailable ?? []).map(({ key, kind, reason }) => ({
            key,
            label: powerKindLabel(kind),
            reason,
        })),
        truncated: payload.truncated === true,
        observedAt: payload.observedAt,
    }
}
