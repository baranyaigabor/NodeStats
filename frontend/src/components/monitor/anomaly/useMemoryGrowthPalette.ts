'use client'

import { useMemo } from 'react'
import { type MemoryGrowthSuspect } from '@fullstack-starter/shared'
import { useLatest } from '@/components/desktop/alert-delivery'
import type { NodeInfo } from '@/components/monitor/data'
import { findWorkload, workloadHierarchy, type WorkloadTarget } from '@/components/monitor/workload-hierarchy'
import { usePaletteProvider } from '@/components/palette/palette-context'
import type { PaletteAvailability, PaletteEntry, PaletteProvider } from '@/components/palette/palette-types'
import { useMemorySuspects } from './memory-growth-client'
import { growthLabel } from './memory-growth-format'

/** Id of the provider, unique among the palette sources. */
export const MEMORY_GROWTH_PROVIDER_ID = 'memory-growth'

/** Title of the entry that opens the fastest growing suspect. */
export const SHOW_SUSPECTS_TITLE = 'Show memory growth suspects'

const ENABLED: PaletteAvailability = { enabled: true }
const NO_SUSPECTS: PaletteAvailability = {
    enabled: false,
    code: 'unsupported',
    reason: 'No workload shows sustained memory growth right now.',
}
const WORKLOAD_GONE: PaletteAvailability = {
    enabled: false,
    code: 'unsupported',
    reason: 'This workload is no longer reported.',
}
const KEYWORDS = ['memory', 'leak', 'growth', 'anomaly', 'suspect', 'rising'] as const
const SUBTITLE_SEPARATOR = ' · '
const BADGE = 'Memory growth'

/** Entry points of the workspace the entries use. */
export interface MemoryGrowthNavigation {
    openNode(nodeId: string): void
    openWorkload(nodeId: string, item: WorkloadTarget): void
}

/** Everything the dashboard hands to the memory growth palette provider. */
export interface MemoryGrowthPaletteInput {
    readonly account: string | null
    readonly nodes: readonly Pick<NodeInfo, 'id' | 'workloads'>[]
    readonly navigation: MemoryGrowthNavigation
}

/** Live view of the workspace that the entries read when they render and run, never when they are built. */
export interface MemoryGrowthSource {
    nodes(): MemoryGrowthPaletteInput['nodes']
    readonly navigation: MemoryGrowthNavigation
}

function target(source: MemoryGrowthSource, suspect: MemoryGrowthSuspect): WorkloadTarget | undefined {
    if (suspect.subject.kind !== 'workload') return undefined
    const node = source.nodes().find(({ id }) => id === suspect.nodeId)
    return node ? findWorkload(workloadHierarchy(node.workloads ?? []), suspect.subject.id) : undefined
}

function open(source: MemoryGrowthSource, suspect: MemoryGrowthSuspect): void {
    const item = target(source, suspect)
    if (item) source.navigation.openWorkload(suspect.nodeId, item)
    else source.navigation.openNode(suspect.nodeId)
}

function suspectEntry(source: MemoryGrowthSource, suspect: MemoryGrowthSuspect): PaletteEntry {
    return {
        id: `memory-growth:${suspect.nodeId}:${suspect.subject.id}`,
        kind: 'workload',
        title: `${suspect.subject.name} memory growth`,
        subtitle: [suspect.nodeName, growthLabel(suspect.fit)].join(SUBTITLE_SEPARATOR),
        badge: BADGE,
        keywords: [...KEYWORDS, suspect.subject.name],
        icon: 'workloads',
        availability: () => (suspect.subject.kind === 'process' || target(source, suspect) ? ENABLED : WORKLOAD_GONE),
        run: () => open(source, suspect),
    }
}

/**
 * Builds the entries of the memory growth provider: one that opens the fastest growing suspect and one per suspect.
 * @param source Live view of the workspace.
 * @param suspects Suspects of the account, fastest growing first.
 */
export function memoryGrowthEntries(
    source: MemoryGrowthSource,
    suspects: readonly MemoryGrowthSuspect[],
): PaletteEntry[] {
    const [fastest] = suspects
    const summary: PaletteEntry = {
        id: 'memory-growth:show',
        kind: 'action',
        title: SHOW_SUSPECTS_TITLE,
        subtitle: fastest
            ? `${suspects.length} ${suspects.length === 1 ? 'suspect' : 'suspects'}, fastest ${fastest.subject.name}`
            : 'None right now',
        badge: BADGE,
        keywords: KEYWORDS,
        icon: 'workloads',
        availability: () => (fastest ? ENABLED : NO_SUSPECTS),
        run: () => {
            if (fastest) open(source, fastest)
        },
    }
    return [summary, ...suspects.map((suspect) => suspectEntry(source, suspect))]
}

/**
 * Registers the memory growth entries of the signed-in account in the command palette while the dashboard is mounted.
 * The entries are rebuilt only when the suspects change, and they read the latest workspace when they run.
 * @param input Account, nodes and navigation of the dashboard.
 */
export function useMemoryGrowthPalette(input: MemoryGrowthPaletteInput): void {
    const { account } = input
    const suspects = useMemorySuspects(account ?? undefined)
    const latest = useLatest(input)
    const source = useMemo<MemoryGrowthSource>(
        () => ({
            nodes: () => latest.current.nodes,
            navigation: {
                openNode: (nodeId) => latest.current.navigation.openNode(nodeId),
                openWorkload: (nodeId, item) => latest.current.navigation.openWorkload(nodeId, item),
            },
        }),
        [latest],
    )
    const provider = useMemo<PaletteProvider | null>(
        () =>
            account
                ? {
                      id: MEMORY_GROWTH_PROVIDER_ID,
                      account,
                      entries: memoryGrowthEntries(source, suspects ?? []),
                  }
                : null,
        [account, source, suspects],
    )
    usePaletteProvider(provider)
}
