/**
 * Reader of the `cpuTopology` section for the per-core heatmap. The agent reports which logical processors a
 * machine has and, where the platform states it, whether a core is a performance or an efficiency core. A core
 * whose class is `unknown`, and a machine without the section, keep the plain index order.
 * @module
 */
import { z } from 'zod'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import type { CoreInfo } from './core-topology'

/** Name of the section the agent reports the topology in. */
export const CPU_TOPOLOGY_SECTION = 'cpuTopology'

/** Most processors a topology lists. A larger report is truncated by the agent and by this reader. */
export const MAX_TOPOLOGY_CPUS = 1024

const CLASSIFIED = ['performance', 'efficiency'] as const

const CpuEntrySchema = z
    .object({
        id: z.number().int().min(0).max(MAX_TOPOLOGY_CPUS).optional().catch(undefined),
        class: z.string().optional().catch(undefined),
    })
    .catch({})

const CpuTopologyPayloadSchema = z.object({ cpus: z.array(CpuEntrySchema).max(MAX_TOPOLOGY_CPUS) })

function isClassified(value: string | undefined): value is (typeof CLASSIFIED)[number] {
    return (CLASSIFIED as readonly (string | undefined)[]).includes(value)
}

/**
 * Reads the core classes out of a `cpuTopology` section. Entries without a logical id are skipped, because
 * only the id ties a core to its `cpu.core.{id}` reading, and an unknown class is left out instead of guessed.
 * @param section The section, `undefined` while it is loading.
 * @returns The cores, or `undefined` when the section has no usable data.
 */
export function topologyFromSection(section: NodeSection | undefined): CoreInfo[] | undefined {
    const payload = parseSectionPayload(section, CpuTopologyPayloadSchema)
    if (payload === undefined) return undefined
    const cores = payload.cpus.flatMap(({ id, class: coreClass }) =>
        id === undefined ? [] : [isClassified(coreClass) ? { id, class: coreClass } : { id }],
    )
    return cores.length > 0 ? cores : undefined
}

/**
 * Serializes a topology into a string that is equal whenever the topology is, so a hook can depend on it.
 * @param topology Cores of the node.
 */
export function topologyKey(topology: readonly CoreInfo[] | undefined): string {
    return topology === undefined ? '' : JSON.stringify(topology)
}

/**
 * Reads a topology back from {@link topologyKey}.
 * @param key Serialized topology.
 */
export function parseTopologyKey(key: string): CoreInfo[] | undefined {
    return key === '' ? undefined : (JSON.parse(key) as CoreInfo[])
}
