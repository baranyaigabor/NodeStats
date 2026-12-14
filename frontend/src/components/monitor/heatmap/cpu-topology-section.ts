/**
 * Reader of the `cpuTopology` section for the per-core heatmap. The agent reports which logical processors a
 * machine has and, where the platform states it, whether a core is a performance or an efficiency core. The
 * field definitions come from the shared contract (`CpuTopologyCpuSchema`), and the reader stays tolerant per
 * entry: one malformed processor is skipped instead of discarding the whole topology. A core whose class is
 * `unknown`, and a machine without the section, keep the plain index order.
 * @module
 */
import { z } from 'zod'
import { CpuTopologyCpuSchema, type CpuCoreClass } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import type { CoreInfo } from './core-topology'

/** Name of the section the agent reports the topology in. */
export const CPU_TOPOLOGY_SECTION = 'cpuTopology'

/** Most processors a topology lists. A larger report is truncated by the agent and by this reader. */
export const MAX_TOPOLOGY_CPUS = 1024

const CpuEntrySchema = z
    .object({
        id: CpuTopologyCpuSchema.shape.id.catch(undefined),
        class: CpuTopologyCpuSchema.shape.class.catch(undefined),
    })
    .catch({})

const CpuTopologyPayloadSchema = z.object({ cpus: z.array(CpuEntrySchema).max(MAX_TOPOLOGY_CPUS) })

type ClassifiedCoreClass = Exclude<CpuCoreClass, 'unknown'>

function isClassified(value: CpuCoreClass | undefined): value is ClassifiedCoreClass {
    return value === 'performance' || value === 'efficiency'
}

function hasUsableId(id: number | undefined): id is number {
    return id !== undefined && id <= MAX_TOPOLOGY_CPUS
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
        hasUsableId(id) ? [isClassified(coreClass) ? { id, class: coreClass } : { id }] : [],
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
