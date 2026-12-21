import { z } from 'zod'

/** Longest reason text a source state carries, in characters. The agent cuts longer reasons. */
export const HARDWARE_REASON_MAX_CHARS = 160

/** Most adapters in `gpuDetails.adapters`. */
export const GPU_MAX_ADAPTERS = 16

/** Most processes in `gpuDetails.processes`. */
export const GPU_MAX_PROCESSES = 64

/** Most devices in `power.devices`. */
export const POWER_MAX_DEVICES = 32

/** Most entries of a `sources` object. */
export const HARDWARE_MAX_SOURCES = 16

const MAX_IDENTIFIER_CHARS = 128
const MAX_TEXT_CHARS = 64
const MAX_SOURCE_NAME_CHARS = 32
const MAX_STATUS_FLAGS = 16
const MAX_STATUS_FLAG_CHARS = 8
const MAX_WATTS = 5_000
const MAX_CHIP_WATTS = 1_800
const MAX_WATT_HOURS = 100_000
const MAX_VOLTS = 1_000
const MAX_RATE_WATTS = 10_000
const MAX_MINUTES = 7 * 24 * 60
const MAX_RUNTIME_SECONDS = 10_000_000
const MAX_CYCLE_COUNT = 1_000_000
const MAX_LOAD_PERCENT = 200
const MAX_HEALTH_PERCENT = 200
const MAX_WINDOW_MS = 3_600_000
const MAX_MEGAHERTZ = 100_000
const MAX_RPM = 100_000
const MAX_CORES = 100_000
const MAX_PCIE_GENERATION = 7
const MAX_PCIE_WIDTH = 64
const MAX_PID = 4_294_967_295
const MIN_TEMPERATURE_C = -50
const MAX_TEMPERATURE_C = 250

/**
 * Makes a field optional and drops a value that does not fit instead of failing the section, so one bad
 * number never hides the rest of the payload and never turns into a wrong value.
 */
const tolerant = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)

const text = (maxChars: number) => tolerant(z.string().max(maxChars))
const identifier = z.string().min(1).max(MAX_IDENTIFIER_CHARS)
const percent = tolerant(z.number().min(0).max(100))
const bytes = tolerant(z.number().int().nonnegative())
const megahertz = tolerant(z.number().int().nonnegative().max(MAX_MEGAHERTZ))
const nonNegative = (max: number) => tolerant(z.number().min(0).max(max))
const minutes = tolerant(z.number().int().nonnegative().max(MAX_MINUTES))
const timestamp = tolerant(z.iso.datetime({ offset: true }))

/** Statuses of one hardware source or entry. Semantics are fixed in `docs/spec/sections/hardware.md`. */
export const HARDWARE_SOURCE_STATUSES = ['ok', 'stale', 'unknown', 'denied', 'unsupported'] as const

/** An unknown status is read as `unknown`, never as `ok`. */
export const HardwareSourceStatusSchema = z.enum(HARDWARE_SOURCE_STATUSES).catch('unknown')
export type HardwareSourceStatus = z.infer<typeof HardwareSourceStatusSchema>

const reason = text(HARDWARE_REASON_MAX_CHARS)

/** The state of one source inside a section. A partly readable source is `ok` and names what is missing. */
export const HardwareSourceStateSchema = z.object({
    status: HardwareSourceStatusSchema,
    reason,
})
export type HardwareSourceState = z.infer<typeof HardwareSourceStateSchema>

const sourceStates = tolerant(
    z
        .record(z.string().max(MAX_SOURCE_NAME_CHARS), HardwareSourceStateSchema)
        .refine((states) => Object.keys(states).length <= HARDWARE_MAX_SOURCES),
)

/** Size class of an Apple Silicon chip within its generation. */
export const APPLE_CHIP_VARIANTS = ['base', 'pro', 'max', 'ultra'] as const

/** Identity of the processor. `appleSilicon` is `false` on an Intel Mac, which has no energy source. */
export const AppleChipSchema = z.object({
    appleSilicon: z.boolean(),
    name: text(MAX_TEXT_CHARS),
    family: tolerant(z.string().regex(/^M\d{1,3}$/)),
    variant: tolerant(z.enum(APPLE_CHIP_VARIANTS)),
})
export type AppleChip = z.infer<typeof AppleChipSchema>

/** Average power of one chip domain over the window, in watts. `watts` is absent unless `status` is `ok`. */
export const AppleEnergyDomainSchema = z.object({
    status: HardwareSourceStatusSchema,
    watts: nonNegative(MAX_CHIP_WATTS),
    reason,
})
export type AppleEnergyDomain = z.infer<typeof AppleEnergyDomainSchema>

/** Chip power per domain. `combinedWatts` is CPU + GPU + ANE and only present when all three are `ok`. */
export const AppleChipEnergySchema = z.object({
    windowMs: tolerant(z.number().int().nonnegative().max(MAX_WINDOW_MS)),
    cpu: tolerant(AppleEnergyDomainSchema),
    gpu: tolerant(AppleEnergyDomainSchema),
    ane: tolerant(AppleEnergyDomainSchema),
    dram: tolerant(AppleEnergyDomainSchema),
    combinedWatts: nonNegative(MAX_CHIP_WATTS),
})
export type AppleChipEnergy = z.infer<typeof AppleChipEnergySchema>

/** Pressure levels of the macOS memory manager. */
export const APPLE_PRESSURE_LEVELS = ['normal', 'warning', 'critical'] as const

/** Memory pressure and swap. Every field is absent when the kernel does not publish it. */
export const AppleMemoryPressureSchema = z.object({
    level: tolerant(z.enum(APPLE_PRESSURE_LEVELS)),
    freePercent: tolerant(z.number().int().min(0).max(100)),
    swapTotalBytes: bytes,
    swapUsedBytes: bytes,
    swapEncrypted: tolerant(z.boolean()),
})
export type AppleMemoryPressure = z.infer<typeof AppleMemoryPressureSchema>

/** Payload fields of the `appleSilicon` section (fast tier, macOS only). Sources: `ioreport`, `memoryPressure`. */
export const AppleSiliconSectionSchema = z.object({
    chip: tolerant(AppleChipSchema),
    energy: tolerant(AppleChipEnergySchema),
    memoryPressure: tolerant(AppleMemoryPressureSchema),
    sources: sourceStates,
})
export type AppleSiliconSection = z.infer<typeof AppleSiliconSectionSchema>

/** Makers of graphics adapters. A new vendor reads as `other`. */
export const GPU_VENDORS = ['nvidia', 'amd', 'intel', 'apple', 'microsoft', 'other'] as const
export const GpuVendorSchema = z.enum(GPU_VENDORS).catch('other')
export type GpuVendor = z.infer<typeof GpuVendorSchema>

/** What a process does with the adapter. */
export const GPU_PROCESS_KINDS = ['compute', 'graphics', 'unknown'] as const
export const GpuProcessKindSchema = z.enum(GPU_PROCESS_KINDS).catch('unknown')
export type GpuProcessKind = z.infer<typeof GpuProcessKindSchema>

/** Dedicated (VRAM) and shared (GTT or shared GPU memory) memory of one adapter, in bytes. */
export const GpuMemorySchema = z.object({
    dedicatedTotalBytes: bytes,
    dedicatedUsedBytes: bytes,
    sharedTotalBytes: bytes,
    sharedUsedBytes: bytes,
})
export type GpuMemory = z.infer<typeof GpuMemorySchema>

/** Clock speeds in megahertz. */
export const GpuClocksSchema = z.object({
    graphicsMhz: megahertz,
    memoryMhz: megahertz,
})
export type GpuClocks = z.infer<typeof GpuClocksSchema>

/** The PCIe link: the current and the maximum generation (1 to 7) and lane count. */
export const GpuPcieSchema = z.object({
    generation: tolerant(z.number().int().min(1).max(MAX_PCIE_GENERATION)),
    width: tolerant(z.number().int().min(1).max(MAX_PCIE_WIDTH)),
    maxGeneration: tolerant(z.number().int().min(1).max(MAX_PCIE_GENERATION)),
    maxWidth: tolerant(z.number().int().min(1).max(MAX_PCIE_WIDTH)),
})
export type GpuPcie = z.infer<typeof GpuPcieSchema>

/**
 * One graphics adapter merged from every source that sees it. `id` is `pci:<address>` where a PCI address is
 * known, so the same adapter keeps its id across sources and samples. `status` is `ok` when any source
 * delivered values, and `reason` names the fields a source could not read.
 */
export const GpuAdapterSchema = z.object({
    id: identifier,
    vendor: GpuVendorSchema,
    status: HardwareSourceStatusSchema,
    reason,
    sources: tolerant(z.array(z.string().max(MAX_SOURCE_NAME_CHARS)).max(HARDWARE_MAX_SOURCES)),
    name: text(MAX_TEXT_CHARS),
    pciAddress: tolerant(z.string().max(MAX_TEXT_CHARS)),
    pciId: tolerant(z.string().regex(/^[0-9a-f]{4}:[0-9a-f]{4}$/)),
    driver: text(MAX_TEXT_CHARS),
    driverVersion: text(MAX_TEXT_CHARS),
    coreCount: tolerant(z.number().int().nonnegative().max(MAX_CORES)),
    memory: tolerant(GpuMemorySchema),
    utilizationPercent: percent,
    memoryControllerPercent: percent,
    encoderPercent: percent,
    decoderPercent: percent,
    temperatureC: tolerant(z.number().min(MIN_TEMPERATURE_C).max(MAX_TEMPERATURE_C)),
    powerW: nonNegative(MAX_WATTS),
    powerLimitW: nonNegative(MAX_WATTS),
    fanPercent: percent,
    fanRpm: tolerant(z.number().int().nonnegative().max(MAX_RPM)),
    clocks: tolerant(GpuClocksSchema),
    pcie: tolerant(GpuPcieSchema),
})
export type GpuAdapter = z.infer<typeof GpuAdapterSchema>

/**
 * One process that uses an adapter. The memory figures are absent when the driver does not report them, and
 * `memoryStatus` says why: `unsupported` (for example NVIDIA under WDDM) or `denied` (another user's process).
 * An absent figure is never a measured zero.
 */
export const GpuProcessSchema = z.object({
    pid: z.number().int().nonnegative().max(MAX_PID),
    adapterId: identifier,
    kind: GpuProcessKindSchema,
    memoryStatus: HardwareSourceStatusSchema,
    sources: tolerant(z.array(z.string().max(MAX_SOURCE_NAME_CHARS)).max(HARDWARE_MAX_SOURCES)),
    name: text(MAX_TEXT_CHARS),
    dedicatedBytes: bytes,
    sharedBytes: bytes,
})
export type GpuProcess = z.infer<typeof GpuProcessSchema>

/**
 * Whether the platform has a source that attributes graphics memory to processes. `unsupported` means the
 * `processes` list is empty by construction (macOS), not that nothing uses the adapter.
 */
export const GpuProcessSourceSchema = z.enum(['available', 'unsupported'])
export type GpuProcessSource = z.infer<typeof GpuProcessSourceSchema>

/**
 * Payload fields of the `gpuDetails` section (medium tier, partial only where `processSource` is `available`). Sources: `nvml`, `sysfs`, `fdinfo`,
 * `windows`, `ioregistry`, depending on the platform. The process list is a bounded sample, so a process
 * missing from it has not exited.
 */
export const GpuDetailsSectionSchema = z.object({
    adapters: tolerant(z.array(GpuAdapterSchema).max(GPU_MAX_ADAPTERS)),
    processes: tolerant(z.array(GpuProcessSchema).max(GPU_MAX_PROCESSES)),
    /** Absent from agents that predate it, which listed processes wherever they could. */
    processSource: tolerant(GpuProcessSourceSchema),
    sources: sourceStates,
})
export type GpuDetailsSection = z.infer<typeof GpuDetailsSectionSchema>

/** Whether a device is a laptop style battery or an uninterruptible power supply. */
export const POWER_DEVICE_KINDS = ['battery', 'ups'] as const

/** The reader that produced a device. */
export const POWER_DEVICE_SOURCES = ['sysfs', 'iokit', 'wmi', 'nut'] as const

/** What a device does with its stored energy. An unknown value reads as `unknown`. */
export const POWER_CHARGE_STATES = ['charging', 'discharging', 'full', 'notCharging', 'unknown'] as const

/** How the capacity in watt hours was obtained. `voltageEstimate` is charge multiplied by the pack voltage. */
export const POWER_CAPACITY_BASES = ['reported', 'voltageEstimate'] as const

/** Which supply feeds the machine. */
export const POWER_SOURCE_KINDS = ['ac', 'battery'] as const

/** Fields that only a UPS reports. `statusFlags` are the NUT status tokens such as `OL`, `OB` and `LB`. */
export const UpsDetailsSchema = z.object({
    runtimeSeconds: tolerant(z.number().int().nonnegative().max(MAX_RUNTIME_SECONDS)),
    loadPercent: tolerant(z.number().min(0).max(MAX_LOAD_PERCENT)),
    inputVoltageV: nonNegative(MAX_VOLTS),
    outputVoltageV: nonNegative(MAX_VOLTS),
    statusFlags: tolerant(z.array(z.string().max(MAX_STATUS_FLAG_CHARS)).max(MAX_STATUS_FLAGS)),
    missedPolls: tolerant(z.number().int().nonnegative()),
})
export type UpsDetails = z.infer<typeof UpsDetailsSchema>

/**
 * One battery or UPS.
 *
 * `chargeRateW` is positive while the device charges and negative while it discharges. Capacities are in watt
 * hours and absent when unknown. A real zero (for example `cycleCount: 0`) is a number. For a UPS, `status` is
 * `stale` after three missed polls and the device disappears after ten.
 */
export const PowerDeviceSchema = z.object({
    id: identifier,
    kind: tolerant(z.enum(POWER_DEVICE_KINDS)),
    source: tolerant(z.enum(POWER_DEVICE_SOURCES)),
    status: HardwareSourceStatusSchema,
    reason,
    name: text(MAX_TEXT_CHARS),
    manufacturer: text(MAX_TEXT_CHARS),
    model: text(MAX_TEXT_CHARS),
    technology: text(MAX_TEXT_CHARS),
    collectedAt: timestamp,
    state: z.enum(POWER_CHARGE_STATES).optional().catch('unknown'),
    acOnline: tolerant(z.boolean()),
    percent,
    cycleCount: tolerant(z.number().int().nonnegative().max(MAX_CYCLE_COUNT)),
    designWh: nonNegative(MAX_WATT_HOURS),
    fullChargeWh: nonNegative(MAX_WATT_HOURS),
    currentWh: nonNegative(MAX_WATT_HOURS),
    healthPercent: tolerant(z.number().min(0).max(MAX_HEALTH_PERCENT)),
    capacityBasis: tolerant(z.enum(POWER_CAPACITY_BASES)),
    chargeRateW: tolerant(z.number().min(-MAX_RATE_WATTS).max(MAX_RATE_WATTS)),
    voltageV: nonNegative(MAX_VOLTS),
    timeToEmptyMinutes: minutes,
    timeToFullMinutes: minutes,
    ups: tolerant(UpsDetailsSchema),
})
export type PowerDevice = z.infer<typeof PowerDeviceSchema>

/** The status of the two sources of the `power` section. */
export const PowerSourcesSchema = z.object({
    battery: tolerant(HardwareSourceStateSchema),
    ups: tolerant(HardwareSourceStateSchema),
})
export type PowerSources = z.infer<typeof PowerSourcesSchema>

/**
 * Payload fields of the `power` section (medium tier). Batteries come first, then UPS devices, each group
 * ordered by `id`. `powerSource` says whether the machine runs on `ac` or on its `battery`.
 */
export const PowerSectionSchema = z.object({
    powerSource: tolerant(z.enum(POWER_SOURCE_KINDS)),
    devices: tolerant(z.array(PowerDeviceSchema).max(POWER_MAX_DEVICES)),
    sources: tolerant(PowerSourcesSchema),
})
export type PowerSection = z.infer<typeof PowerSectionSchema>

/**
 * Payload schemas of the hardware sections by section name, without the metadata fields. A consumer registers
 * them with `withSectionMeta` from `monitor-sections.ts`, for example in `SAMPLE_SECTION_SCHEMAS`.
 */
export const HARDWARE_SECTION_PAYLOADS = {
    appleSilicon: AppleSiliconSectionSchema,
    gpuDetails: GpuDetailsSectionSchema,
    power: PowerSectionSchema,
} as const

export type HardwareSectionName = keyof typeof HARDWARE_SECTION_PAYLOADS
