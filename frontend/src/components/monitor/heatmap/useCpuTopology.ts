'use client'

import { useMemo } from 'react'
import { useNodeSection } from '@/lib/monitor/sections/use-node-sections'
import type { CoreInfo } from './core-topology'
import { CPU_TOPOLOGY_SECTION, parseTopologyKey, topologyFromSection, topologyKey } from './cpu-topology-section'

/**
 * Core classes of a node from its `cpuTopology` section. The result keeps its identity while the topology
 * stays the same, so a poll that returns the same cores does not redraw the heatmap.
 * @param nodeId Node whose topology is read.
 * @param enabled Whether to read the section, for example only for a visible paired node.
 * @returns The cores, or `undefined` while the host reports no usable topology.
 */
export function useCpuTopology(nodeId: string, enabled: boolean): readonly CoreInfo[] | undefined {
    const { section } = useNodeSection(nodeId, CPU_TOPOLOGY_SECTION, { enabled })
    const key = useMemo(() => topologyKey(topologyFromSection(section)), [section])
    return useMemo(() => parseTopologyKey(key), [key])
}
