import { z } from 'zod'
import { AgentCapabilitiesSchema } from './monitor-capabilities.js'
import { MonitorTaskProcessSchema } from './monitor-tasks.js'

/** Pattern of a section name: a camelCase ASCII identifier of at most 32 characters. */
export const SECTION_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/

/** Largest serialized size of one section the agent sends and the server accepts. */
export const SECTION_MAX_BYTES = 262_144

/** Most entries the top-level `sections` metadata map is read with. */
export const SECTION_MAP_MAX_ENTRIES = 64

/** Top-level sample fields that are owned by the sample itself. A section cannot use these names. */
export const RESERVED_SECTION_NAMES = [
    'at',
    'metrics',
    'sections',
    'tasks',
    'workloadControl',
    'sample',
    'metalFps',
] as const

/** Cadence families of the agent scheduler. */
export const SECTION_TIERS = ['fast', 'medium', 'slow'] as const

/** Freshness states of a section. Anything the server does not know is read as `unknown`. */
export const SECTION_STATUSES = ['ok', 'stale', 'unknown', 'denied', 'unsupported'] as const

export const SectionTierSchema = z.enum(SECTION_TIERS)
export const SectionStatusSchema = z.enum(SECTION_STATUSES)
export type SectionTier = z.infer<typeof SectionTierSchema>
export type SectionStatus = z.infer<typeof SectionStatusSchema>

const tolerant = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)

/**
 * Metadata fields the agent registry writes into every section next to the payload fields. Every field is
 * optional and tolerant: an old agent sends none, and a value the server does not understand is dropped
 * (an unknown `status` becomes `unknown`) instead of failing the sample.
 */
export const SECTION_META_SHAPE = {
    tier: tolerant(SectionTierSchema),
    status: SectionStatusSchema.optional().catch('unknown'),
    collectedAt: tolerant(z.iso.datetime({ offset: true })),
    partial: tolerant(z.boolean()),
    intervalMs: tolerant(z.number().int().positive().max(86_400_000)),
}

export const SectionMetaSchema = z.object(SECTION_META_SHAPE)
export type SectionMeta = z.infer<typeof SectionMetaSchema>

/** The key names of the section metadata. */
export const SECTION_META_KEYS: readonly string[] = Object.keys(SECTION_META_SHAPE)

/**
 * Removes the metadata fields from a section.
 *
 * @param section The section as the agent sent it.
 * @returns A copy with the payload fields only.
 */
export function omitSectionMeta(section: object): Record<string, unknown> {
    return Object.fromEntries(Object.entries(section).filter(([key]) => !SECTION_META_KEYS.includes(key)))
}

/**
 * Whether a section carries a value that may replace what is stored. A missing `status` is an old agent that
 * sends no metadata. Any other status than `ok` means the value is not fresh or not shared, so the stored
 * state stays as it is. A section is never read as a deletion.
 *
 * @param meta The metadata of the section.
 * @returns `true` when the payload is a fresh value.
 */
export function sectionIsCurrent(meta: SectionMeta): boolean {
    return meta.status === undefined || meta.status === 'ok'
}

/**
 * Adds the metadata fields to the payload schema of a section.
 *
 * @param schema The object schema of the payload fields.
 * @returns The same schema with the optional metadata fields.
 */
export function withSectionMeta<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
    return schema.extend(SECTION_META_SHAPE)
}

/** Bounded top-N snapshot of the busiest processes. Never a diff: a missing process is not an exited one. */
export const ProcessSampleSchema = z.object({
    limit: z.number().int().min(1).max(200).optional(),
    processes: z.array(MonitorTaskProcessSchema).max(200),
})
export type ProcessSample = z.infer<typeof ProcessSampleSchema>

/**
 * Registry of the typed sample sections. The sample schema composes one tolerant optional field per entry,
 * so a package adds a typed section with one line here. Sections the server only handles in the backend
 * need no entry: they pass through the sample untouched and are validated by their sink.
 */
export const SAMPLE_SECTION_SCHEMAS = {
    capabilities: withSectionMeta(AgentCapabilitiesSchema),
    processSample: withSectionMeta(ProcessSampleSchema),
} as const

export type SampleSectionName = keyof typeof SAMPLE_SECTION_SCHEMAS

const MetadataOnlySectionSchema = z.object({
    ...SECTION_META_SHAPE,
    status: z.enum(['stale', 'unknown', 'denied', 'unsupported']),
})

const tolerantSection = <Schema extends z.ZodObject>(schema: Schema) =>
    z.union([schema, MetadataOnlySectionSchema]).optional().catch(undefined)

type SampleSectionFields = {
    [Name in SampleSectionName]: ReturnType<typeof tolerantSection<(typeof SAMPLE_SECTION_SCHEMAS)[Name]>>
}

/**
 * The optional section fields of a sample. A section is either a full value or, for a status other than `ok`
 * (for example `denied`), only metadata. Anything else counts as absent, so one malformed section never
 * rejects the sample and stops the metrics of the node.
 */
export const sampleSectionFields = Object.fromEntries(
    Object.entries(SAMPLE_SECTION_SCHEMAS).map(([name, schema]) => [name, tolerantSection(schema)]),
) as SampleSectionFields

/** Top-level `sections` map with the metadata of sections that live inside other fields of the sample. */
export const SectionMetaMapSchema = z
    .record(z.string(), SectionMetaSchema)
    .refine(
        (map) =>
            Object.keys(map).length <= SECTION_MAP_MAX_ENTRIES &&
            Object.keys(map).every((name) => SECTION_NAME_PATTERN.test(name)),
    )
    .optional()
    .catch(undefined)

/** Number of cadence intervals after which a section that did not arrive again counts as stale. */
export const SECTION_FRESHNESS_FACTOR = 3

/** Cadence assumed for a section that reports a tier but no `intervalMs`, in milliseconds. */
export const SECTION_TIER_INTERVAL_MS: Record<SectionTier, number> = { fast: 2_000, medium: 10_000, slow: 300_000 }

/** Read states of a stored section. `current` is a fresh value, everything else carries no usable value. */
export const SECTION_STATES = ['current', 'stale', 'unknown', 'denied', 'unsupported'] as const
export const SectionStateSchema = z.enum(SECTION_STATES)
export type SectionState = z.infer<typeof SectionStateSchema>

/** How a stored payload was checked: against a registered schema, or only against the generic section rules. */
export const SectionValidationSchema = z.enum(['typed', 'unvalidated'])
export type SectionValidation = z.infer<typeof SectionValidationSchema>

/** What the freshness of a stored section is computed from. */
export type SectionFreshnessInput = {
    status: SectionStatus
    collectedAt?: Date | null
    intervalMs?: number | null
    tier?: SectionTier | null
}

/**
 * Computes the state a reader sees. A reported `denied`, `unsupported` or `unknown` stays as it is and a
 * reported `stale` stays stale. An `ok` value without a collection time is `unknown`, and one older than
 * {@link SECTION_FRESHNESS_FACTOR} times its cadence is `stale`. A value without any cadence is never
 * called stale, and a missing value is never turned into a zero.
 *
 * @param input The stored status, collection time and cadence.
 * @param now The reference time in epoch milliseconds.
 * @returns The state of the section.
 */
export function computeSectionState(input: SectionFreshnessInput, now: number): SectionState {
    if (input.status !== 'ok') return input.status
    if (!input.collectedAt) return 'unknown'
    const cadence = input.intervalMs ?? (input.tier ? SECTION_TIER_INTERVAL_MS[input.tier] : undefined)
    if (cadence === undefined) return 'current'
    return now - input.collectedAt.getTime() > cadence * SECTION_FRESHNESS_FACTOR ? 'stale' : 'current'
}

/** One stored section of a node as the read API returns it. `payload` is absent while no value was ever reported. */
export const NodeSectionSchema = z.object({
    name: z.string().regex(SECTION_NAME_PATTERN),
    state: SectionStateSchema,
    reportedStatus: SectionStatusSchema,
    validation: SectionValidationSchema,
    payload: z.record(z.string(), z.unknown()).optional(),
    tier: SectionTierSchema.optional(),
    collectedAt: z.iso.datetime({ offset: true }).optional(),
    intervalMs: z.number().int().positive().optional(),
    partial: z.boolean(),
    receivedAt: z.iso.datetime({ offset: true }).optional(),
    sectionVersion: z.number().int().min(1),
})
export type NodeSection = z.infer<typeof NodeSectionSchema>

export const NodeSectionsSchema = z.object({ sections: z.array(NodeSectionSchema) })
export type NodeSections = z.infer<typeof NodeSectionsSchema>
