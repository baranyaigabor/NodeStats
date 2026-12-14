/**
 * Tolerant readers of the section API responses. Every field except the name is optional and a value the
 * client does not understand is dropped instead of failing the whole response, so one malformed section never
 * hides the others. The server names the read state `state`; `freshness` and `status` are read as well, for the
 * sections of the local collector. The readers accept the section either as `{ payload }` next to its metadata
 * or flat, with the payload fields beside the metadata as the agent sends them.
 * @module
 */
import { z } from 'zod'
import { SECTION_MAP_MAX_ENTRIES, SECTION_NAME_PATTERN, SectionTierSchema } from '@fullstack-starter/shared'
import { DATA_STATES, type NodeSection, type SectionState } from './section-model'

const MAX_INTERVAL_MS = 86_400_000

const WIRE_FRESHNESS = ['current', 'ok', 'stale', 'unknown', 'denied', 'unsupported'] as const

const META_KEYS: ReadonlySet<string> = new Set([
    'name',
    'state',
    'reportedStatus',
    'validation',
    'sectionVersion',
    'freshness',
    'status',
    'tier',
    'collectedAt',
    'receivedAt',
    'intervalMs',
    'partial',
    'payload',
])

const tolerant = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)

const timestamp = z.iso.datetime({ offset: true })

const EnvelopeSchema = z.looseObject({
    name: tolerant(z.string().regex(SECTION_NAME_PATTERN)),
    state: tolerant(z.enum(WIRE_FRESHNESS)),
    freshness: tolerant(z.enum(WIRE_FRESHNESS)),
    status: tolerant(z.enum(WIRE_FRESHNESS)),
    tier: tolerant(SectionTierSchema),
    collectedAt: tolerant(timestamp),
    receivedAt: tolerant(timestamp),
    intervalMs: tolerant(z.number().int().positive().max(MAX_INTERVAL_MS)),
    partial: tolerant(z.boolean()),
    payload: tolerant(z.record(z.string(), z.unknown())),
})

type Envelope = z.infer<typeof EnvelopeSchema>

function wireFreshness(envelope: Envelope): SectionState {
    const wire = envelope.state ?? envelope.freshness ?? envelope.status ?? 'unknown'
    return wire === 'ok' ? 'current' : wire
}

function flatPayload(envelope: Envelope): Record<string, unknown> | undefined {
    const fields = Object.entries(envelope).filter(([key]) => !META_KEYS.has(key))
    return fields.length > 0 ? Object.fromEntries(fields) : undefined
}

function payloadOf(envelope: Envelope, freshness: SectionState): Record<string, unknown> | undefined {
    if (!DATA_STATES.includes(freshness)) return undefined
    return envelope.payload ?? flatPayload(envelope)
}

/**
 * Turns one section of a response into the client model. A section without data (`unknown`, `denied`,
 * `unsupported`) never carries a payload, whatever the response contains.
 * @param name Name of the section.
 * @param envelope Section as the response holds it.
 */
export function toNodeSection(name: string, envelope: Envelope): NodeSection {
    const freshness = wireFreshness(envelope)
    return {
        name,
        freshness,
        partial: envelope.partial === true,
        tier: envelope.tier,
        collectedAt: envelope.collectedAt,
        receivedAt: envelope.receivedAt,
        intervalMs: envelope.intervalMs,
        payload: payloadOf(envelope, freshness),
    }
}

type NamedEnvelope = readonly [string | undefined, Envelope]

function namedSections(entries: readonly NamedEnvelope[]): NodeSection[] {
    const sections = new Map<string, NodeSection>()
    for (const [key, envelope] of entries) {
        const name = key ?? envelope.name
        if (name === undefined || !SECTION_NAME_PATTERN.test(name) || sections.has(name)) continue
        sections.set(name, toNodeSection(name, envelope))
        if (sections.size >= SECTION_MAP_MAX_ENTRIES) break
    }
    return [...sections.values()]
}

function unnamed(envelopes: readonly Envelope[]): NamedEnvelope[] {
    return envelopes.map((envelope) => [undefined, envelope])
}

const ListWireSchema = z.union([
    z.array(EnvelopeSchema),
    z.object({ sections: z.array(EnvelopeSchema) }),
    z.object({ sections: z.record(z.string(), EnvelopeSchema) }),
])

/**
 * Schema of `GET /monitor/nodes/:id/sections`. It yields the sections the response names, at most
 * `SECTION_MAP_MAX_ENTRIES`, and skips entries without a valid name.
 */
export const SectionListResponseSchema = ListWireSchema.transform((body): NodeSection[] => {
    if (Array.isArray(body)) return namedSections(unnamed(body))
    if (Array.isArray(body.sections)) return namedSections(unnamed(body.sections))
    return namedSections(Object.entries(body.sections))
})

const SingleWireSchema = z.union([
    z.object({ section: EnvelopeSchema }).transform(({ section }) => section),
    EnvelopeSchema,
])

/**
 * Builds the schema of `GET /monitor/nodes/:id/sections/:name`.
 * @param name Name of the requested section. It wins over a name the body carries.
 */
export function sectionResponseSchema(name: string) {
    return SingleWireSchema.transform((envelope): NodeSection => toNodeSection(name, envelope))
}
