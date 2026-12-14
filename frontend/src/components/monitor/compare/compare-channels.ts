/**
 * Metric channels that a comparison can plot. A channel names the series that are comparable across nodes
 * and workloads; the unit of every series still comes from the data, so a percent trace never shares an axis
 * with a byte trace.
 * @module
 */

/** Identifier of a comparison channel. It is part of the deep link. */
export const COMPARE_CHANNEL_IDS = ['cpu', 'memory', 'network'] as const

export type CompareChannelId = (typeof COMPARE_CHANNEL_IDS)[number]

/** Channel opened when a link names none. */
export const DEFAULT_COMPARE_CHANNEL: CompareChannelId = 'cpu'

/** Description of one channel. */
export interface CompareChannel {
    readonly id: CompareChannelId
    readonly label: string
    /** Metric keys a node reports for this channel. */
    readonly nodeKeys: readonly string[]
    /** Key suffixes of a workload, appended to the workload id with a dot. */
    readonly workloadSuffixes: readonly string[]
}

/** Catalog of channels in display order. */
export const COMPARE_CHANNELS: readonly CompareChannel[] = [
    { id: 'cpu', label: 'CPU', nodeKeys: ['cpu.usage'], workloadSuffixes: ['cpu.used'] },
    { id: 'memory', label: 'Memory', nodeKeys: ['memory.usage', 'memory.used'], workloadSuffixes: ['memory.used'] },
    { id: 'network', label: 'Network', nodeKeys: ['network.download', 'network.upload'], workloadSuffixes: [] },
]

/**
 * Checks that a value names a known channel.
 * @param value Candidate identifier, usually read from a link.
 */
export function isCompareChannelId(value: unknown): value is CompareChannelId {
    return typeof value === 'string' && (COMPARE_CHANNEL_IDS as readonly string[]).includes(value)
}

/**
 * Looks up a channel by identifier.
 * @param id Known channel identifier.
 */
export function compareChannel(id: CompareChannelId): CompareChannel {
    const channel = COMPARE_CHANNELS.find((candidate) => candidate.id === id)
    if (!channel) throw new Error(`Unknown comparison channel ${id}`)
    return channel
}

/**
 * Lists the history keys a target needs for the given channels.
 * @param channels Channels to plot.
 * @param workloadId Workload id when the target is a workload, otherwise the node itself is meant.
 * @returns Unique keys in channel order.
 */
export function channelKeys(channels: readonly CompareChannelId[], workloadId?: string): string[] {
    const keys = channels.flatMap((id) => {
        const channel = compareChannel(id)
        return workloadId ? channel.workloadSuffixes.map((suffix) => `${workloadId}.${suffix}`) : [...channel.nodeKeys]
    })
    return [...new Set(keys)]
}
