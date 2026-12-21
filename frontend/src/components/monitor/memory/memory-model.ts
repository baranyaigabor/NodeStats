/**
 * View model of the `memoryBreakdown` section. It checks that the parts partition the physical memory, words
 * every part for the platform that measured it, and prepares the drill-down lists. The components only draw
 * what this module computes.
 * @module
 */
import type { z } from 'zod'
import {
    MemoryBreakdownPayloadSchema,
    type MemoryBasis,
    type MemoryDrillStatus,
    type MemoryPartKey,
} from '@fullstack-starter/shared'

/** Name of the section the agent reports the breakdown in. */
export const MEMORY_BREAKDOWN_SECTION = 'memoryBreakdown'

/** Payload of the `memoryBreakdown` section. */
export type MemoryBreakdownPayload = z.infer<typeof MemoryBreakdownPayloadSchema>

/** Key of the tile that stands for memory the parts do not account for. */
export const UNACCOUNTED_KEY = 'unaccounted'

/** Key of a tile of the top level. */
export type MemoryTileKey = MemoryPartKey | typeof UNACCOUNTED_KEY

/** Items of a drill-down group that are laid out. The agent bounds the lists, so this is a safety limit. */
export const MAX_DRILL_ITEMS = 64

/** Characters of a container id that identify it. */
const CONTAINER_ID_CHARS = 12

const PART_LABELS: Record<MemoryTileKey, string> = {
    used: 'Used',
    cache: 'Cache',
    compressed: 'Compressed',
    kernel: 'Kernel',
    free: 'Free',
    available: 'Available',
    other: 'Other',
    unaccounted: 'Unaccounted',
}

const BASIS_PART_LABELS: Record<MemoryBasis, Partial<Record<MemoryTileKey, string>>> = {
    linuxMeminfo: {},
    macosVmStatistics: { used: 'App memory' },
    windowsPhysical: {},
    sysinfo: {},
}

/**
 * Name of a part on a platform. The `used` part of macOS holds the application memory only, because the wired and the
 * compressed memory are parts of their own, so it is not called "Used" next to a sensor that sums them.
 * @param key Part of the breakdown.
 * @param basis Platform rules the agent counted by.
 */
export function partLabel(key: MemoryTileKey, basis: MemoryBasis): string {
    return BASIS_PART_LABELS[basis][key] ?? PART_LABELS[key]
}

const BASIS_LABELS: Record<MemoryBasis, string> = {
    linuxMeminfo: 'Linux, from /proc/meminfo',
    macosVmStatistics: 'macOS, from the virtual memory statistics',
    windowsPhysical: 'Windows, from the physical memory counters',
    sysinfo: 'Generic fallback, from the operating system totals',
}

const PART_NOTES: Record<MemoryBasis, Partial<Record<MemoryTileKey, string>>> = {
    linuxMeminfo: {
        used: 'Anonymous memory plus shared memory.',
        cache: 'Buffers, page cache and reclaimable slab, minus shared memory.',
        kernel: 'Unreclaimable slab, kernel stacks and page tables.',
        free: 'Memory nothing uses at all.',
        other: 'Memory the kernel counters do not attribute to another part.',
    },
    macosVmStatistics: {
        used: "Application memory: anonymous pages that are not purgeable. Activity Monitor's Memory Used adds the Kernel (wired) and Compressed parts, and the Memory used reading adds the file cache that is active as well.",
        cache: 'Cached files. macOS gives them back when apps need the memory.',
        compressed: 'Memory held in compressed form instead of being swapped out.',
        free: 'Memory nothing uses at all.',
        other: 'Memory the virtual memory statistics do not attribute to another part.',
    },
    windowsPhysical: {
        used: 'Physical memory in use.',
        available: 'Physical memory that can be handed out without paging.',
        other: 'Memory the Windows counters do not attribute to another part.',
    },
    sysinfo: {
        used: 'Memory in use.',
        free: 'Memory nothing uses at all.',
        available: 'Memory that can be handed out without swapping.',
        other: 'Memory the operating system totals do not attribute to another part.',
    },
}

const CONTAINERS_DENIED = 'Containers: not reported. The list needs the workload management capability of the policy.'
const CONTAINERS_UNSUPPORTED =
    'Containers: not broken out. On this platform containers run inside the Docker virtual machine, so the memory of the host cannot be split by container.'
const CONTAINERS_MISSING = 'Containers: the host did not send a list with this sample.'
const PARTIAL_NOTE =
    'The host marked this section as partial: the drill-down lists hold the largest entries only, the top level is not affected.'
const PROCESSES_DENIED = 'Processes: not reported. The list needs the task management capability of the policy.'
const PROCESSES_UNSUPPORTED = 'Processes: this platform cannot list the memory of processes.'
const PROCESSES_MISSING = 'Processes: the host did not send a list with this sample.'

/** Whether the parts add up to the physical memory. */
export type PartitionBalance = 'exact' | 'short' | 'over'

/** One part of the top level. */
export interface MemoryPartView {
    readonly key: MemoryTileKey
    readonly label: string
    readonly note?: string
    readonly bytes: number
    /** Share of the physical memory in percent. */
    readonly percent: number
    /** Whether the part has a drill-down. */
    readonly drillable: boolean
}

/** One item of a drill-down list. */
export interface DrillItemView {
    readonly key: string
    readonly label: string
    readonly detail: string
    readonly bytes: number
}

/** One drill-down list at the point in time of the breakdown. */
export interface DrillGroupView {
    readonly id: 'containers' | 'processes'
    readonly title: string
    /** What the byte figures of the items measure. */
    readonly accounting: string
    /** Whether the items may be summed. A process list never may. */
    readonly additive: boolean
    readonly items: readonly DrillItemView[]
    /** Sum of the listed items, only when the items are additive. */
    readonly listedBytes?: number
    /** Processes that run inside the listed containers and are therefore not listed again. */
    readonly excludedCount?: number
    /** Says that the host sends only the largest entries, so the list is a bounded part of the whole. */
    readonly bounded: string
}

/** Everything the memory panel shows. */
export interface MemoryView {
    readonly basis: MemoryBasis
    readonly basisLabel: string
    readonly physicalBytes: number
    readonly availableBytes?: number
    readonly parts: readonly MemoryPartView[]
    readonly balance: PartitionBalance
    /** Physical memory minus the sum of the parts. Negative when the parts exceed the physical memory. */
    readonly differenceBytes: number
    readonly missing: readonly { key: MemoryPartKey; label: string }[]
    /** Why the top level does not account for all of the physical memory. Empty when it does. */
    readonly incompleteReasons: readonly string[]
    /** Set when the host marked the section as partial: the drill-down lists hold the largest entries only. */
    readonly partialNote?: string
    readonly drillGroups: readonly DrillGroupView[]
    /** Lists the host did not send, with what it takes to get them. */
    readonly drillUnavailable: readonly string[]
}

/**
 * Words a byte count as a share of the physical memory.
 * @param bytes Part of the memory.
 * @param physicalBytes Whole memory.
 * @returns Percent, 0 when the machine reports no physical memory.
 */
export function shareOfPhysical(bytes: number, physicalBytes: number): number {
    return physicalBytes > 0 ? (bytes / physicalBytes) * 100 : 0
}

function partitionDifference(payload: MemoryBreakdownPayload): number {
    const sum = payload.parts.reduce((total, { bytes }) => total + bytes, 0)
    return payload.physicalBytes - sum
}

/**
 * Checks the invariant of the section: the parts partition the physical memory.
 * @param payload Payload of the section.
 */
export function partitionBalance(payload: MemoryBreakdownPayload): PartitionBalance {
    const difference = partitionDifference(payload)
    if (difference === 0) return 'exact'
    return difference > 0 ? 'short' : 'over'
}

function toPartView(key: MemoryTileKey, bytes: number, payload: MemoryBreakdownPayload): MemoryPartView {
    return {
        key,
        label: partLabel(key, payload.basis),
        note: PART_NOTES[payload.basis][key],
        bytes,
        percent: shareOfPhysical(bytes, payload.physicalBytes),
        drillable: key === 'used' && hasDrillDown(payload),
    }
}

function hasDrillDown(payload: MemoryBreakdownPayload): boolean {
    return payload.containers !== undefined || payload.processes !== undefined
}

function partViews(payload: MemoryBreakdownPayload, difference: number): MemoryPartView[] {
    const views = payload.parts.map(({ key, bytes }) => toPartView(key, bytes, payload))
    return difference > 0 ? [...views, toPartView(UNACCOUNTED_KEY, difference, payload)] : views
}

function incompleteReasons(payload: MemoryBreakdownPayload, balance: PartitionBalance): string[] {
    const reasons: string[] = []
    const missing = payload.missing ?? []
    if (missing.length > 0) {
        reasons.push(
            `This platform does not report: ${missing.map((key) => partLabel(key, payload.basis).toLowerCase()).join(', ')}.`,
        )
    }
    if (balance === 'short') reasons.push('The parts add up to less than the physical memory.')
    if (balance === 'over') reasons.push('The parts add up to more than the physical memory.')
    return reasons
}

function containerItems(payload: MemoryBreakdownPayload): DrillItemView[] {
    return (payload.containers?.items ?? []).slice(0, MAX_DRILL_ITEMS).map((item) => ({
        key: `${item.runtime}:${item.id}`,
        label: item.id.slice(0, CONTAINER_ID_CHARS),
        detail: item.runtime,
        bytes: item.bytes,
    }))
}

function processItems(payload: MemoryBreakdownPayload): DrillItemView[] {
    return (payload.processes?.items ?? []).slice(0, MAX_DRILL_ITEMS).map((item) => ({
        key: `${item.pid}`,
        label: item.name,
        detail: `PID ${item.pid}`,
        bytes: item.bytes,
    }))
}

function drillGroups(payload: MemoryBreakdownPayload): DrillGroupView[] {
    const groups: DrillGroupView[] = []
    if (payload.containers) {
        const items = containerItems(payload)
        groups.push({
            id: 'containers',
            title: 'Containers',
            accounting: 'Working set of the container control group. Every container is counted once.',
            additive: true,
            bounded: 'The host lists at most 50 containers, largest first.',
            items,
            listedBytes: items.reduce((total, { bytes }) => total + bytes, 0),
        })
    }
    if (payload.processes) {
        groups.push({
            id: 'processes',
            title: 'Processes',
            accounting:
                'Resident memory. Shared pages count in every process that maps them, so the items are not additive.',
            additive: false,
            bounded: 'The host lists at most 10 processes, largest first.',
            items: processItems(payload),
            excludedCount: payload.processes.excludedContainerProcesses,
        })
    }
    return groups
}

/**
 * Tells why a list is missing. Agents that predate the status fields send none, so the reason is inferred: only
 * Linux attributes memory to containers, and every platform lists processes, so a missing list there is the policy.
 */
function listStatus(
    reported: MemoryDrillStatus | undefined,
    present: boolean,
    inferUnsupported: boolean,
): MemoryDrillStatus {
    if (reported !== undefined) return reported
    if (present) return 'ok'
    return inferUnsupported ? 'unsupported' : 'denied'
}

function drillUnavailable(payload: MemoryBreakdownPayload): string[] {
    const reasons: string[] = []
    if (!payload.containers) {
        const status = listStatus(payload.containersStatus, false, payload.basis !== 'linuxMeminfo')
        const words = { ok: CONTAINERS_MISSING, denied: CONTAINERS_DENIED, unsupported: CONTAINERS_UNSUPPORTED }
        reasons.push(words[status])
    }
    if (!payload.processes) {
        const status = listStatus(payload.processesStatus, false, false)
        const words = { ok: PROCESSES_MISSING, denied: PROCESSES_DENIED, unsupported: PROCESSES_UNSUPPORTED }
        reasons.push(words[status])
    }
    return reasons
}

/**
 * Builds the view of a memory breakdown.
 * @param payload Payload of the section.
 * @param partial Whether the host marked the section as partial in its metadata.
 */
export function buildMemoryView(payload: MemoryBreakdownPayload, partial = false): MemoryView {
    const difference = partitionDifference(payload)
    const balance = partitionBalance(payload)
    const reasons = incompleteReasons(payload, balance)
    return {
        basis: payload.basis,
        basisLabel: BASIS_LABELS[payload.basis],
        physicalBytes: payload.physicalBytes,
        availableBytes: payload.availableBytes,
        parts: partViews(payload, difference),
        balance,
        differenceBytes: difference,
        missing: (payload.missing ?? []).map((key) => ({ key, label: partLabel(key, payload.basis) })),
        incompleteReasons: reasons,
        partialNote: partial ? PARTIAL_NOTE : undefined,
        drillGroups: drillGroups(payload),
        drillUnavailable: drillUnavailable(payload),
    }
}

/**
 * Describes a tile for assistive technology and for the tooltip: the name, the size and the share.
 * @param label Name of the tile.
 * @param formattedBytes Size of the tile, already formatted.
 * @param percent Share of the whole in percent.
 */
export function describeTile(label: string, formattedBytes: string, percent: number): string {
    return `${label}, ${formattedBytes}, ${formatPercent(percent)}`
}

/**
 * Formats a share. A real zero stays `0%`; a tiny positive share is not rounded away to zero.
 * @param percent Share in percent.
 */
export function formatPercent(percent: number): string {
    if (percent === 0) return '0%'
    if (percent < 0.1) return '<0.1%'
    return `${percent >= 10 ? Math.round(percent) : percent.toFixed(1)}%`
}
