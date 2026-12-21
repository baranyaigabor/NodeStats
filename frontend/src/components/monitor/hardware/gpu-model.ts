/**
 * View model of the `gpuDetails` section: one card per physical adapter and the processes that use it. The
 * agent merges the sources of an adapter already; this module still deduplicates by PCI address as a second
 * line of defense, so one card is never drawn twice. A figure the host did not report is left out, a driver
 * that does not state process memory is worded as such, and a missing vendor library is shown as not
 * available instead of as an error.
 * @module
 */
import type { z } from 'zod'
import {
    GpuDetailsSectionSchema,
    type GpuAdapter,
    type GpuPcie,
    type GpuProcess,
    type GpuProcessKind,
    type GpuVendor,
    type HardwareSourceStatus,
} from '@fullstack-starter/shared'
import { describeEntryStatus, entryHasValues } from '../sections/entry-status'
import { MISSING_VALUE, type SectionStatusView } from '../sections/section-status-model'
import {
    formatBytes,
    formatCelsius,
    formatMegahertz,
    formatPercentage,
    formatWatts,
    reported,
    type Stat,
} from './hardware-format'

/** Name of the section the agent reports the graphics adapters in. */
export const GPU_DETAILS_SECTION = 'gpuDetails'

/** Schema that reads the payload of the section. */
export const GPU_DETAILS_SCHEMA = GpuDetailsSectionSchema

/** Payload of the `gpuDetails` section. */
export type GpuDetailsPayload = z.infer<typeof GpuDetailsSectionSchema>

const VENDOR_LABELS: Record<GpuVendor, string> = {
    nvidia: 'NVIDIA',
    amd: 'AMD',
    intel: 'Intel',
    apple: 'Apple',
    microsoft: 'Microsoft',
    other: 'Unknown vendor',
}

const PROCESS_KIND_LABELS: Record<GpuProcessKind, string> = {
    compute: 'Compute',
    graphics: 'Graphics',
    unknown: 'Kind unknown',
}

const MEMORY_NOTES: Partial<Record<HardwareSourceStatus, string>> = {
    unsupported: 'Not reported by the driver',
    denied: 'Permission missing',
}

const MEMORY_NOT_REPORTED = 'Not reported'

/** One memory pool of an adapter. */
export interface MemoryPoolView {
    readonly label: string
    readonly used: string
    readonly total: string
    /** The figures of the pool in words. A pool without a known total says how much is in use and no more. */
    readonly summary: string
    /** Share of the pool in use, `undefined` when the pool size or use is unknown. */
    readonly percent?: number
}

/** One process on an adapter. */
export interface GpuProcessView {
    readonly key: string
    readonly name: string
    readonly pid: number
    readonly kind: string
    readonly dedicated: string
    readonly shared: string
    /** Why the memory columns are empty, when they are. */
    readonly memoryNote?: string
}

/** One adapter card. */
export interface GpuAdapterView {
    readonly id: string
    readonly name: string
    readonly vendor: string
    readonly status: SectionStatusView
    readonly hasValues: boolean
    /** What the host could not read of an adapter that otherwise reports values, for example `may not read: fan`. */
    readonly note?: string
    readonly memory: readonly MemoryPoolView[]
    readonly stats: readonly Stat[]
    readonly pcie?: { readonly current: string; readonly maximum: string; readonly reduced: boolean }
    readonly sources: string
    readonly processes: readonly GpuProcessView[]
}

/** One source of the section and its state. */
export interface GpuSourceView {
    readonly key: string
    readonly status: SectionStatusView
}

/** Everything the GPU panel shows. */
export interface GpuView {
    readonly adapters: readonly GpuAdapterView[]
    /** Whether the platform can list the processes that use an adapter. Without it no process sentence is shown. */
    readonly processesListed: boolean
    /** Processes on an adapter the section does not list. */
    readonly otherProcesses: readonly GpuProcessView[]
    readonly sources: readonly GpuSourceView[]
}

function normalizedPci(address: string | undefined): string | undefined {
    const trimmed = address?.trim().toLowerCase()
    if (!trimmed) return undefined
    return /^[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/.test(trimmed) ? `0000:${trimmed}` : trimmed
}

function adapterIdentity(adapter: GpuAdapter): string {
    const address = normalizedPci(adapter.pciAddress)
    return address ? `pci:${address}` : adapter.id.toLowerCase()
}

function fillMissing<Value extends object>(primary: Value, fallback: Value): Value {
    const defined = Object.entries(primary).filter(([, value]) => value !== undefined)
    return { ...fallback, ...Object.fromEntries(defined) } as Value
}

/**
 * Merges adapters that stand for the same physical device. Two adapters are the same when they share a PCI
 * address or an id. Adapters that merely share a PCI vendor and device id stay apart, because two identical
 * cards are two cards. The first adapter keeps its figures and gains the ones it lacks.
 * @param adapters Adapters of the section.
 */
export function dedupeAdapters(adapters: readonly GpuAdapter[]): GpuAdapter[] {
    const merged = new Map<string, GpuAdapter>()
    for (const adapter of adapters) {
        const identity = adapterIdentity(adapter)
        const existing = merged.get(identity)
        if (!existing) {
            merged.set(identity, adapter)
            continue
        }
        const sources = [...new Set([...(existing.sources ?? []), ...(adapter.sources ?? [])])].sort()
        merged.set(identity, { ...fillMissing(existing, adapter), sources: sources.length > 0 ? sources : undefined })
    }
    return [...merged.values()]
}

function poolSummary(used: number | undefined, total: number | undefined): string {
    if (used !== undefined && total !== undefined) return `${formatBytes(used)} of ${formatBytes(total)}`
    if (used !== undefined) return `${formatBytes(used)} in use`
    return `${formatBytes(total)} total`
}

function pool(label: string, used: number | undefined, total: number | undefined): MemoryPoolView | undefined {
    if (used === undefined && total === undefined) return undefined
    const percent = used !== undefined && total !== undefined && total > 0 ? (used / total) * 100 : undefined
    return { label, used: formatBytes(used), total: formatBytes(total), summary: poolSummary(used, total), percent }
}

function sharedPoolLabel(adapter: GpuAdapter): string {
    return adapter.vendor === 'apple' ? 'Unified memory' : 'Shared (system memory)'
}

function memoryPools(adapter: GpuAdapter): MemoryPoolView[] {
    const memory = adapter.memory
    if (!memory) return []
    return [
        pool('Dedicated (VRAM)', memory.dedicatedUsedBytes, memory.dedicatedTotalBytes),
        pool(sharedPoolLabel(adapter), memory.sharedUsedBytes, memory.sharedTotalBytes),
    ].filter((entry): entry is MemoryPoolView => entry !== undefined)
}

function stat(label: string, value: string | undefined): Stat | undefined {
    return value === undefined ? undefined : { label, value }
}

function powerStat(adapter: GpuAdapter): Stat | undefined {
    if (adapter.powerW === undefined) return undefined
    const limit = adapter.powerLimitW === undefined ? '' : ` of ${formatWatts(adapter.powerLimitW)}`
    return { label: 'Power', value: `${formatWatts(adapter.powerW)}${limit}` }
}

function fanStat(adapter: GpuAdapter): Stat | undefined {
    if (adapter.fanPercent === undefined && adapter.fanRpm === undefined) return undefined
    const parts = [
        adapter.fanPercent === undefined ? undefined : formatPercentage(adapter.fanPercent),
        adapter.fanRpm === undefined ? undefined : `${adapter.fanRpm} rpm`,
    ]
    return { label: 'Fan', value: parts.filter(Boolean).join(' · ') }
}

function clockStat(adapter: GpuAdapter): Stat | undefined {
    const clocks = adapter.clocks
    if (!clocks || (clocks.graphicsMhz === undefined && clocks.memoryMhz === undefined)) return undefined
    const graphics = clocks.graphicsMhz === undefined ? undefined : `core ${formatMegahertz(clocks.graphicsMhz)}`
    const memory = clocks.memoryMhz === undefined ? undefined : `memory ${formatMegahertz(clocks.memoryMhz)}`
    return { label: 'Clocks', value: [graphics, memory].filter(Boolean).join(' · ') }
}

function optional<Value>(value: Value | undefined, format: (value: Value) => string): string | undefined {
    return value === undefined ? undefined : format(value)
}

function adapterStats(adapter: GpuAdapter): Stat[] {
    return reported([
        stat('Utilization', optional(adapter.utilizationPercent, formatPercentage)),
        stat('Memory controller', optional(adapter.memoryControllerPercent, formatPercentage)),
        stat('Video encoder', optional(adapter.encoderPercent, formatPercentage)),
        stat('Video decoder', optional(adapter.decoderPercent, formatPercentage)),
        stat('Temperature', optional(adapter.temperatureC, formatCelsius)),
        powerStat(adapter),
        fanStat(adapter),
        clockStat(adapter),
        stat('Driver', [adapter.driver, adapter.driverVersion].filter(Boolean).join(' ') || undefined),
        stat('PCI address', adapter.pciAddress),
    ])
}

function linkText(generation: number | undefined, width: number | undefined): string {
    const gen = generation === undefined ? MISSING_VALUE : `Gen ${generation}`
    const lanes = width === undefined ? MISSING_VALUE : `x${width}`
    return `${gen} ${lanes}`
}

/**
 * Compares the current PCIe link with the maximum the adapter and the slot allow.
 * @param pcie Link the host reported.
 * @returns The two link texts and whether the current link is below the maximum, or `undefined` without a link.
 */
export function pcieView(pcie: GpuPcie | undefined): GpuAdapterView['pcie'] {
    if (!pcie || (pcie.generation === undefined && pcie.width === undefined)) return undefined
    const lower = (current: number | undefined, maximum: number | undefined) =>
        current !== undefined && maximum !== undefined && current < maximum
    return {
        current: linkText(pcie.generation, pcie.width),
        maximum: linkText(pcie.maxGeneration, pcie.maxWidth),
        reduced: lower(pcie.generation, pcie.maxGeneration) || lower(pcie.width, pcie.maxWidth),
    }
}

function processView(process: GpuProcess): GpuProcessView {
    const hasMemory = entryHasValues(process.memoryStatus)
    return {
        key: `${process.adapterId}:${process.pid}`,
        name: process.name ?? `PID ${process.pid}`,
        pid: process.pid,
        kind: PROCESS_KIND_LABELS[process.kind],
        dedicated: hasMemory ? formatBytes(process.dedicatedBytes) : MISSING_VALUE,
        shared: hasMemory ? formatBytes(process.sharedBytes) : MISSING_VALUE,
        memoryNote: hasMemory ? undefined : (MEMORY_NOTES[process.memoryStatus] ?? MEMORY_NOT_REPORTED),
    }
}

function adapterView(adapter: GpuAdapter, processes: readonly GpuProcess[]): GpuAdapterView {
    return {
        id: adapter.id,
        name: adapter.name ?? `${VENDOR_LABELS[adapter.vendor]} adapter`,
        vendor: VENDOR_LABELS[adapter.vendor],
        status: describeEntryStatus(adapter.status, adapter.reason),
        hasValues: entryHasValues(adapter.status),
        note: adapter.reason,
        memory: memoryPools(adapter),
        stats: adapterStats(adapter),
        pcie: pcieView(adapter.pcie),
        sources: (adapter.sources ?? []).join(', '),
        processes: processes.filter((process) => process.adapterId === adapter.id).map(processView),
    }
}

/** Source of the macOS accelerator registry, which cannot attribute graphics memory to processes. */
const REGISTRY_SOURCE = 'ioregistry'

/**
 * Whether the platform lists processes. An agent that predates `processSource` is judged by its sources: one that
 * only has the macOS registry cannot list processes.
 */
function canListProcesses(payload: GpuDetailsPayload): boolean {
    if (payload.processSource !== undefined) return payload.processSource === 'available'
    const sources = Object.keys(payload.sources ?? {})
    return !(sources.length > 0 && sources.every((source) => source === REGISTRY_SOURCE))
}

/**
 * Builds the view of the GPU section.
 * @param payload Payload of the section.
 */
export function buildGpuView(payload: GpuDetailsPayload): GpuView {
    const adapters = dedupeAdapters(payload.adapters ?? [])
    const processes = payload.processes ?? []
    const known = new Set(adapters.map(({ id }) => id))
    return {
        adapters: adapters.map((adapter) => adapterView(adapter, processes)),
        processesListed: canListProcesses(payload),
        otherProcesses: processes.filter(({ adapterId }) => !known.has(adapterId)).map(processView),
        sources: Object.entries(payload.sources ?? {}).map(([key, state]) => ({
            key,
            status: describeEntryStatus(state.status, state.reason),
        })),
    }
}

/**
 * Whether the payload has anything the panel can show: an adapter, or a source the agent was not allowed to read.
 * @param payload Payload of the section.
 */
export function gpuHasContent(payload: GpuDetailsPayload): boolean {
    return (
        (payload.adapters?.length ?? 0) > 0 ||
        Object.values(payload.sources ?? {}).some(({ status }) => status === 'denied')
    )
}
