/**
 * Core identity and grouping. The agent may report a core class (performance or efficiency cores) in an
 * optional `cpuTopology` section; without it, cores stay in index order in one unlabeled group.
 * @module
 */

/** One entry of the optional `cpuTopology` section of a node. */
export interface CoreInfo {
    /** Logical CPU index, the `{i}` of `cpu.core.{i}`. */
    readonly id: number
    /** Core class as the agent reports it, for example `performance` or `efficiency`. */
    readonly class?: string
}

/** Cores that are shown together, optionally under a label. */
export interface CoreGroup {
    readonly id: string
    /** `null` when the grouping carries no information, for example on a uniform CPU. */
    readonly label: string | null
    readonly cores: readonly number[]
}

const CORE_KEY = /^cpu\.core\.(\d+)$/
const KEY_PREFIX = 'cpu.core.'
const UNCLASSIFIED_ID = 'class:unclassified'
const MAX_CONTIGUOUS_CORES = 4096

const KNOWN_CLASSES: Readonly<Record<string, { rank: number; label: string }>> = {
    performance: { rank: 0, label: 'P-cores' },
    efficiency: { rank: 1, label: 'E-cores' },
}

/**
 * Reads the logical CPU index of a metric key.
 * @param key Metric key.
 * @returns The index, or `null` when the key is not a per-core load.
 */
export function coreIndex(key: string): number | null {
    const match = CORE_KEY.exec(key)
    return match ? Number(match[1]) : null
}

/**
 * Builds the metric key of a core.
 * @param id Logical CPU index.
 */
export function coreKey(id: number): string {
    return `${KEY_PREFIX}${id}`
}

/**
 * Joins indices into a stable string that can serve as a dependency key.
 * @param ids Logical CPU indices.
 */
export function joinCoreIds(ids: readonly number[]): string {
    return sortedUnique(ids).join(',')
}

/**
 * Reads indices back from {@link joinCoreIds}.
 * @param key Joined indices.
 */
export function parseCoreIds(key: string): number[] {
    return key ? key.split(',').map(Number) : []
}

/**
 * Number under which a core is shown. It matches the one-based numbering of the existing core grid.
 * @param id Logical CPU index.
 */
export function coreNumber(id: number): number {
    return id + 1
}

/**
 * Lists the indices that may have history. A core that went offline leaves a hole in the live list, so the
 * contiguous range up to the highest live index is requested; a very large index falls back to the live list.
 * @param liveIds Indices that report a load right now.
 */
export function historyCoreIds(liveIds: readonly number[]): number[] {
    const live = sortedUnique(liveIds)
    const highest = live.at(-1)
    if (highest === undefined || highest >= MAX_CONTIGUOUS_CORES) return live
    return Array.from({ length: highest + 1 }, (_, id) => id)
}

function classLabel(name: string): string {
    return KNOWN_CLASSES[name]?.label ?? `${name.charAt(0).toUpperCase()}${name.slice(1)} cores`
}

function classRank(name: string): number {
    return KNOWN_CLASSES[name]?.rank ?? Object.keys(KNOWN_CLASSES).length
}

function sortedUnique(ids: readonly number[]): number[] {
    return [...new Set(ids)].sort((left, right) => left - right)
}

/**
 * Splits cores into labeled groups by class. Classified groups come first (performance, efficiency, other
 * classes alphabetically), cores without a known class follow, and every group keeps index order. Without any
 * class information, or when every core has the same class, there is one unlabeled group in index order.
 * @param ids Logical CPU indices that are shown.
 * @param topology Optional core classes of the node. Entries for cores that are not shown are ignored.
 */
export function groupCores(ids: readonly number[], topology?: readonly CoreInfo[]): CoreGroup[] {
    const cores = sortedUnique(ids)
    const classOf = new Map((topology ?? []).flatMap(({ id, class: name }) => (name ? [[id, name] as const] : [])))
    const byClass = new Map<string, number[]>()
    const unclassified: number[] = []
    for (const id of cores) {
        const name = classOf.get(id)
        if (name === undefined) unclassified.push(id)
        else byClass.set(name, [...(byClass.get(name) ?? []), id])
    }
    if (byClass.size === 0 || (byClass.size === 1 && unclassified.length === 0)) {
        return [{ id: 'all', label: null, cores }]
    }
    const groups = [...byClass.entries()]
        .sort(([left], [right]) => classRank(left) - classRank(right) || left.localeCompare(right))
        .map(([name, members]) => ({ id: `class:${name}`, label: classLabel(name), cores: members }))
    return unclassified.length
        ? [...groups, { id: UNCLASSIFIED_ID, label: 'Other cores', cores: unclassified }]
        : groups
}
