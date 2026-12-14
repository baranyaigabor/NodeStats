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

type SampleSectionFields = {
    [Name in SampleSectionName]: z.ZodCatch<z.ZodOptional<(typeof SAMPLE_SECTION_SCHEMAS)[Name]>>
}

/**
 * The optional section fields of a sample. A section that does not match its schema counts as absent, so one
 * malformed section never rejects the sample and stops the metrics of the node.
 */
export const sampleSectionFields = Object.fromEntries(
    Object.entries(SAMPLE_SECTION_SCHEMAS).map(([name, schema]) => [name, tolerant(schema)]),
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
