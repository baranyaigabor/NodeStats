import { z } from 'zod'
import { AgentCapabilitiesSchema } from './monitor-capabilities.js'
import { ProcessSampleSchema, SECTION_META_SHAPE, withSectionMeta } from './monitor-sections.js'
import { AppleSiliconSectionSchema, GpuDetailsSectionSchema, PowerSectionSchema } from './sections/hardware.js'
import {
    CpuTopologySectionSchema,
    FailedServicesSectionSchema,
    MemoryBreakdownSectionSchema,
    OsLimitsSectionSchema,
    PowerSourcesSectionSchema,
} from './sections/host.js'
import { listenersSectionSchema, meshVpnSectionSchema } from './sections/network.js'

/**
 * Registry of the typed sample sections. The sample schema composes one tolerant optional field per entry,
 * so a package adds a typed section with one line here. Sections the server only handles in the backend
 * need no entry: they pass through the sample untouched and are validated by their sink. This holds for
 * `inventory`, `authEvents` and `uptimeChecks` as long as their sink schemas differ from the ones in
 * `sections/network.ts`, because an entry here would validate the section twice against different bounds.
 *
 * The registry lives next to the section modules instead of inside `monitor-sections.ts`, because those modules
 * import the metadata fields from there and would otherwise form an import cycle.
 */
export const SAMPLE_SECTION_SCHEMAS = {
    capabilities: withSectionMeta(AgentCapabilitiesSchema),
    processSample: withSectionMeta(ProcessSampleSchema),
    cpuTopology: CpuTopologySectionSchema,
    osLimits: OsLimitsSectionSchema,
    failedServices: FailedServicesSectionSchema,
    memoryBreakdown: MemoryBreakdownSectionSchema,
    powerSources: PowerSourcesSectionSchema,
    appleSilicon: withSectionMeta(AppleSiliconSectionSchema),
    gpuDetails: withSectionMeta(GpuDetailsSectionSchema),
    power: withSectionMeta(PowerSectionSchema),
    listeners: listenersSectionSchema,
    meshVpn: meshVpnSectionSchema,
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
