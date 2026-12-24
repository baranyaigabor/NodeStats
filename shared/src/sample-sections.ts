import { z } from 'zod'
import { AgentCapabilitiesSchema } from './monitor-capabilities.js'
import { HardwareHealthSectionSchema } from './monitor-health.js'
import { ProcessSampleSchema, SECTION_META_SHAPE, withSectionMeta } from './monitor-sections.js'
import { AppleSiliconSectionSchema, GpuDetailsSectionSchema, PowerSectionSchema } from './sections/hardware.js'
import {
    CpuTopologySectionSchema,
    FailedServicesSectionSchema,
    MemoryBreakdownSectionSchema,
    OsLimitsSectionSchema,
    PowerSourcesSectionSchema,
} from './sections/host.js'
import {
    authEventsSectionSchema,
    inventorySectionSchema,
    listenersSectionSchema,
    meshVpnSectionSchema,
    uptimeChecksSectionSchema,
} from './sections/network.js'
import { StartupItemsSectionSchema } from './sections/startup-items.js'
import { WatchedProcessesSectionSchema } from './sections/watched-processes.js'
import { WORKLOAD_SECTION_SCHEMAS } from './sections/workloads.js'

/**
 * Registry of the typed sample sections. The sample schema composes one tolerant optional field per entry,
 * so a package adds a typed section with one line here. Sections the server only handles in the backend
 * need no entry: they pass through the sample untouched and are validated by their sink. A section with a
 * sink that is also registered here is parsed twice: the sample parse applies the agent schema, the sink then
 * applies its own, which only needs to be as strict as the sink requires. `serviceMap` and `workloadInventory`
 * stay out on purpose: their sinks validate them with the schemas the agent payload follows.
 *
 * The registry lives next to the section modules instead of inside `monitor-sections.ts`, because those modules
 * import the metadata fields from there and would otherwise form an import cycle.
 */
export const SAMPLE_SECTION_SCHEMAS = {
    capabilities: withSectionMeta(AgentCapabilitiesSchema),
    processSample: withSectionMeta(ProcessSampleSchema),
    watchedProcesses: WatchedProcessesSectionSchema,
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
    authEvents: authEventsSectionSchema,
    uptimeChecks: uptimeChecksSectionSchema,
    inventory: inventorySectionSchema,
    workloadDeep: WORKLOAD_SECTION_SCHEMAS.workloadDeep,
    cleanupInventory: WORKLOAD_SECTION_SCHEMAS.cleanupInventory,
    imageFreshness: WORKLOAD_SECTION_SCHEMAS.imageFreshness,
    benchmark: WORKLOAD_SECTION_SCHEMAS.benchmark,
    hardwareHealth: withSectionMeta(HardwareHealthSectionSchema),
    startupItems: StartupItemsSectionSchema,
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
