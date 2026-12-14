'use client'

import { useEffect, useMemo, useRef } from 'react'
import { useSession } from '@/lib/use-session'
import { usePaletteProvider } from '../../palette/palette-context'
import { buildPanelProvider, type PanelProviderInput } from './panel-palette'
import type { PanelRegistry } from './registry'
import type { SectionPanelDefinition } from './section-types'

/** Input of {@link usePanelPalette}. */
export interface PanelPaletteInput extends Pick<PanelProviderInput, 'nodeId' | 'nodeName' | 'placement'> {
    /** Registry the panels are looked up in. */
    readonly registry: PanelRegistry
    /** Ids of the panels on screen. */
    readonly panelIds: readonly string[]
    /** Brings a panel into view. The entries call the latest version of it. */
    readonly reveal: (definition: SectionPanelDefinition) => void
}

/**
 * Registers one palette entry per panel the host shows, for as long as the panels are on screen. The provider
 * is rebuilt only when the set of panels, the node or the account changes, and an entry always calls the
 * latest `reveal`.
 * @param input Node, placement, the panels on screen and how to reveal one.
 */
export function usePanelPalette({ nodeId, nodeName, placement, registry, panelIds, reveal }: PanelPaletteInput): void {
    const { data } = useSession()
    const account = data?.user.id ?? null
    const revealRef = useRef(reveal)
    useEffect(() => {
        revealRef.current = reveal
    })
    const idKey = panelIds.join(',')
    const provider = useMemo(() => {
        const definitions = idKey === '' ? [] : idKey.split(',').flatMap((id) => registry.find(id) ?? [])
        if (definitions.length === 0) return null
        const jumps = definitions.map((definition) => ({ definition, run: () => revealRef.current(definition) }))
        return buildPanelProvider({ nodeId, nodeName, placement, account, jumps })
    }, [idKey, registry, account, nodeId, nodeName, placement])
    usePaletteProvider(provider)
}
