import { z } from 'zod'
import { SECTION_META_SHAPE } from '../monitor-sections.js'

const timestamp = z.iso.datetime({ offset: true })
const count = z.number().int().nonnegative()

/** Metadata the agent registry writes into every section. */
const sectionMetadata = SECTION_META_SHAPE

/** Class of a logical processor. Absent means the platform does not state it. */
export const CpuCoreClassSchema = z.enum(['performance', 'efficiency', 'unknown'])
export type CpuCoreClass = z.infer<typeof CpuCoreClassSchema>

/** One logical processor of the `cpuTopology` section. */
export const CpuTopologyCpuSchema = z.object({
    /** Index of the `cpu.core.{id}` series. Absent while the processor is offline. */
    id: count.optional(),
    /** Number the operating system gives the processor. */
    osId: count,
    online: z.boolean(),
    class: CpuCoreClassSchema.optional(),
    /** Performance tier, 0 being the fastest. Present only when the machine has several tiers. */
    level: count.optional(),
    cluster: count.optional(),
    package: count.optional(),
    /** Relative compute capacity the Linux kernel states for the processor. */
    capacity: count.optional(),
})
export type CpuTopologyCpu = z.infer<typeof CpuTopologyCpuSchema>

/** Payload of the `cpuTopology` section. */
export const CpuTopologyPayloadSchema = z.object({
    source: z.enum(['sysfs', 'ioreg', 'cpuSets', 'sysinfo']),
    /** True when the processors differ in class or level. */
    heterogeneous: z.boolean(),
    truncated: z.boolean().optional(),
    cpus: z.array(CpuTopologyCpuSchema),
})

/** The `cpuTopology` section: slow tier, delivered on change. */
export const CpuTopologySectionSchema = z.object({
    ...sectionMetadata,
    ...CpuTopologyPayloadSchema.partial().shape,
})
export type CpuTopologySection = z.infer<typeof CpuTopologySectionSchema>

/** State of a part of the `osLimits` section. */
export const OsLimitStateSchema = z.enum(['ok', 'unsupported', 'unknown'])
export type OsLimitState = z.infer<typeof OsLimitStateSchema>

/** Why a part of the `osLimits` section has no value. */
export const OsLimitReasonSchema = z.enum(['noInodeAccounting', 'network', 'unreadable'])
export type OsLimitReason = z.infer<typeof OsLimitReasonSchema>

/** Inode usage of one mounted filesystem. `id` joins the `storage.{id}.*` metrics. */
export const InodeFilesystemSchema = z.object({
    mount: z.string(),
    id: z.string(),
    fsType: z.string().optional(),
    state: OsLimitStateSchema,
    reason: OsLimitReasonSchema.optional(),
    total: count.optional(),
    used: count.optional(),
    free: count.optional(),
    percent: z.number().min(0).max(100).optional(),
})
export type InodeFilesystem = z.infer<typeof InodeFilesystemSchema>

/** Usage against a limit. A missing limit stays absent, and `unlimited` marks a kernel stated no limit. */
export const DescriptorUsageSchema = z.object({
    used: count,
    limit: count.optional(),
    unlimited: z.boolean().optional(),
    percent: z.number().min(0).optional(),
})
export type DescriptorUsage = z.infer<typeof DescriptorUsageSchema>

/** One process of the descriptor ranking. */
export const DescriptorProcessSchema = DescriptorUsageSchema.extend({
    pid: count,
    name: z.string(),
})
export type DescriptorProcess = z.infer<typeof DescriptorProcessSchema>

/** Payload of the `osLimits` section. */
export const OsLimitsPayloadSchema = z.object({
    inodes: z.object({
        state: OsLimitStateSchema,
        truncated: z.boolean().optional(),
        filesystems: z.array(InodeFilesystemSchema),
    }),
    fileDescriptors: z.object({
        state: OsLimitStateSchema,
        reason: OsLimitReasonSchema.optional(),
        system: DescriptorUsageSchema.optional(),
        processes: z.array(DescriptorProcessSchema),
        scanned: count,
        unreadable: count,
        truncated: z.boolean().optional(),
    }),
})

/** The `osLimits` section: slow tier. */
export const OsLimitsSectionSchema = z.object({
    ...sectionMetadata,
    ...OsLimitsPayloadSchema.partial().shape,
})
export type OsLimitsSection = z.infer<typeof OsLimitsSectionSchema>

/** Service manager a `failedServices` report came from. */
export const ServiceManagerSchema = z.enum(['systemd', 'launchd', 'windowsServices'])
export type ServiceManager = z.infer<typeof ServiceManagerSchema>

/** One failed service. Intentionally stopped services are never listed. */
export const FailedServiceUnitSchema = z.object({
    name: z.string(),
    displayName: z.string().optional(),
    state: z.enum(['failed', 'restarting']),
    /** Raw systemd result, or `exit-code` and `signal` on the other platforms. */
    result: z.string().optional(),
    exitCode: z.number().int().optional(),
    signal: z.number().int().optional(),
    /** Absent where the platform does not state when the unit failed. */
    since: timestamp.optional(),
})
export type FailedServiceUnit = z.infer<typeof FailedServiceUnitSchema>

/** Payload of the `failedServices` section. */
export const FailedServicesPayloadSchema = z.object({
    manager: ServiceManagerSchema,
    /** Failures found, including those that did not fit the bounded list. */
    total: count,
    truncated: z.boolean().optional(),
    /**
     * Candidates that were left out on purpose and are not part of `total`. Absent means nothing was left out.
     * `triggerStart` counts services the manager starts on demand, `benignExitCode` services that stopped with
     * an exit code documented as a success.
     */
    excluded: z
        .object({
            triggerStart: count.optional(),
            benignExitCode: count.optional(),
        })
        .optional(),
    units: z.array(FailedServiceUnitSchema),
})

/** The `failedServices` section: slow tier, delivered on change. */
export const FailedServicesSectionSchema = z.object({
    ...sectionMetadata,
    ...FailedServicesPayloadSchema.partial().shape,
})
export type FailedServicesSection = z.infer<typeof FailedServicesSectionSchema>

/** One part of the physical memory partition. */
export const MemoryPartKeySchema = z.enum(['used', 'cache', 'compressed', 'kernel', 'free', 'available', 'other'])
export type MemoryPartKey = z.infer<typeof MemoryPartKeySchema>

/** Accounting rules of a memory breakdown. */
export const MemoryBasisSchema = z.enum(['linuxMeminfo', 'macosVmStatistics', 'windowsPhysical', 'sysinfo'])
export type MemoryBasis = z.infer<typeof MemoryBasisSchema>

/**
 * Whether a drill-down list of the memory breakdown is present and, when it is not, why: `denied` by the policy of
 * the machine, or `unsupported` by the platform whatever the policy says. Agents that predate it omit the field.
 */
export const MemoryDrillStatusSchema = z.enum(['ok', 'denied', 'unsupported'])
export type MemoryDrillStatus = z.infer<typeof MemoryDrillStatusSchema>

/** Payload of the `memoryBreakdown` section. The parts add up to `physicalBytes`. */
export const MemoryBreakdownPayloadSchema = z.object({
    basis: MemoryBasisSchema,
    physicalBytes: count,
    /** Memory obtainable without swapping. Not a part of the partition. */
    availableBytes: count.optional(),
    parts: z.array(z.object({ key: MemoryPartKeySchema, bytes: count })),
    /** Parts the platform cannot state. They are absent from `parts`, never zero. */
    missing: z.array(MemoryPartKeySchema).optional(),
    processes: z
        .object({
            accounting: z.literal('rss'),
            /** Resident memory counts shared pages in every process, so the items are never summed. */
            summable: z.literal(false),
            excludedContainerProcesses: count.optional(),
            items: z.array(z.object({ pid: count, name: z.string(), bytes: count })),
        })
        .optional(),
    processesStatus: MemoryDrillStatusSchema.optional(),
    containers: z
        .object({
            accounting: z.literal('cgroupWorkingSet'),
            items: z.array(
                z.object({
                    id: z.string(),
                    runtime: z.enum(['docker', 'containerd', 'crio', 'podman', 'unknown']),
                    bytes: count,
                }),
            ),
        })
        .optional(),
    containersStatus: MemoryDrillStatusSchema.optional(),
})

/** The `memoryBreakdown` section: medium tier, partial because its drill-down lists are bounded. */
export const MemoryBreakdownSectionSchema = z.object({
    ...sectionMetadata,
    ...MemoryBreakdownPayloadSchema.partial().shape,
})
export type MemoryBreakdownSection = z.infer<typeof MemoryBreakdownSectionSchema>

/** What a power reading measures. */
export const PowerKindSchema = z.enum(['system', 'package', 'cpu', 'gpu', 'battery', 'memory', 'other'])
export type PowerKind = z.infer<typeof PowerKindSchema>

/** The source the node accumulates energy from. */
export const DesignatedPowerSourceSchema = z.object({
    key: z.string(),
    kind: PowerKindSchema,
    label: z.string(),
    /** `system` measures the whole machine, `partial` only a part of it. */
    coverage: z.enum(['system', 'partial']),
    watts: z.number().nonnegative(),
    /** Monotonic within `counterEpoch`. */
    energyWh: z.number().nonnegative().optional(),
})
export type DesignatedPowerSource = z.infer<typeof DesignatedPowerSourceSchema>

/** One power reading. Readings with `overlap` true must not be added to any other reading. */
export const PowerSourceReadingSchema = z.object({
    key: z.string(),
    kind: PowerKindSchema,
    label: z.string(),
    watts: z.number(),
    overlap: z.boolean(),
})
export type PowerSourceReading = z.infer<typeof PowerSourceReadingSchema>

/** Payload of the `powerSources` section. */
export const PowerSourcesPayloadSchema = z.object({
    /**
     * Identity of the energy counter. A change means the counter restarted from zero, because the
     * collector restarted or another source was designated, and nothing may be subtracted across it.
     */
    counterEpoch: z.string().optional(),
    /** When the collector took the readings. */
    observedAt: timestamp,
    designated: DesignatedPowerSourceSchema.optional(),
    sources: z.array(PowerSourceReadingSchema),
    unavailable: z
        .array(z.object({ key: z.string(), kind: PowerKindSchema, reason: z.string().optional() }))
        .optional(),
    truncated: z.boolean().optional(),
})

/** The `powerSources` section: medium tier. */
export const PowerSourcesSectionSchema = z.object({
    ...sectionMetadata,
    ...PowerSourcesPayloadSchema.partial().shape,
})
export type PowerSourcesSection = z.infer<typeof PowerSourcesSectionSchema>

/** Every host section an agent may add to a sample. All of them are optional. */
export const HostSectionsSchema = z.object({
    cpuTopology: CpuTopologySectionSchema.optional(),
    osLimits: OsLimitsSectionSchema.optional(),
    failedServices: FailedServicesSectionSchema.optional(),
    memoryBreakdown: MemoryBreakdownSectionSchema.optional(),
    powerSources: PowerSourcesSectionSchema.optional(),
})
export type HostSections = z.infer<typeof HostSectionsSchema>
