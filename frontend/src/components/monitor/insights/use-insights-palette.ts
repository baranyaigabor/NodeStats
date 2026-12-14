'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { NodeCapabilityStatus } from '@fullstack-starter/shared'
import { useSession } from '@/lib/use-session'
import { useLatest } from '@/components/desktop/alert-delivery'
import { usePaletteProvider } from '@/components/palette/palette-context'
import type { PaletteProvider } from '@/components/palette/palette-types'
import type { HostView } from '../monitor-queries'
import { insightPanelEntries } from './insights-palette'
import { scrollToPanel } from './panel-navigation'

/** Everything the node detail hands to the insight palette provider. */
export interface InsightsPaletteInput {
    readonly nodeId: string
    readonly nodeName: string
    readonly local: boolean
    readonly folderName?: string
    readonly capabilities: NodeCapabilityStatus | undefined
    readonly workloadOpen: boolean
    readonly openView: (view: HostView) => void
}

function useStableCapabilities(capabilities: NodeCapabilityStatus | undefined): NodeCapabilityStatus | undefined {
    const [stable, setStable] = useState(capabilities)
    if (JSON.stringify(stable) !== JSON.stringify(capabilities)) setStable(capabilities)
    return stable
}

/**
 * Registers the entries that jump to the insight panels of the open node while its detail is mounted. A local machine
 * has no section API, so it registers nothing. The entries read the latest state when they run.
 * @param input The open node and how to open a view of it.
 */
export function useInsightsPalette(input: InsightsPaletteInput): void {
    const { nodeId, nodeName, local, folderName } = input
    const capabilities = useStableCapabilities(input.capabilities)
    const account = useSession().data?.user.id ?? null
    const latest = useLatest(input)
    const pending = useRef<(() => void) | null>(null)
    useEffect(() => () => pending.current?.(), [])
    const provider = useMemo<PaletteProvider | null>(
        () =>
            local
                ? null
                : {
                      id: `insight-panels:${nodeId}`,
                      account,
                      entries: insightPanelEntries({
                          node: { id: nodeId, name: nodeName },
                          folderName,
                          capabilities,
                          workloadOpen: () => latest.current.workloadOpen,
                          openView: (view) => latest.current.openView(view),
                          scrollTo: (title) => {
                              pending.current?.()
                              pending.current = scrollToPanel(title)
                          },
                      }),
                  },
        [local, account, nodeId, nodeName, folderName, capabilities, latest],
    )
    usePaletteProvider(provider)
}
