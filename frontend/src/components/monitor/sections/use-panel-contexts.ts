'use client'

import { useMemo } from 'react'
import { localCapabilityView } from '@/lib/monitor/sections/local-capability-view'
import { useNodeSections } from '@/lib/monitor/sections/use-node-sections'
import { serverBackedScope } from './paired-host'
import { accessiblePanels, buildPanelContext, needsSource, type PanelContext } from './panel-context'
import type { SectionHostScope } from './SectionPanels'
import type { SectionPanelDefinition } from './section-types'
import { useNow } from './use-now'

/** The panels of a placement the host offers, and the way to read the context of each. */
export interface PanelContexts {
    /** Panels the capability gate does not hide. */
    readonly accessible: readonly SectionPanelDefinition[]
    /**
     * The context a panel reads.
     * @param definition Declaration of the panel.
     */
    readonly contextOf: (definition: SectionPanelDefinition) => PanelContext<SectionHostScope>
}

/**
 * Reads the sections the panels of a placement need and tells each panel where its data comes from. Each source,
 * the shown node and the paired server node, is only read while a panel needs it.
 * @param panels Panels of the placement.
 * @param scope Scope of the host detail.
 */
export function usePanelContexts(panels: readonly SectionPanelDefinition[], scope: SectionHostScope): PanelContexts {
    const accessible = accessiblePanels(panels, scope)
    const serverScope = serverBackedScope(scope)
    const own = useNodeSections(scope.nodeId, {
        enabled: scope.active && needsSource(accessible, scope, false),
        refreshMs: scope.refreshIntervalMs,
        local: scope.local,
    })
    const paired = useNodeSections(serverScope.nodeId, {
        enabled: scope.active && needsSource(accessible, scope, true),
        refreshMs: scope.refreshIntervalMs,
        local: serverScope.local,
    })
    const localView = useMemo(
        () => (scope.local ? localCapabilityView(own.sections) : undefined),
        [scope.local, own.sections],
    )
    const nowMs = useNow(scope.active)
    return {
        accessible,
        contextOf: (definition) => buildPanelContext(definition, scope, { own, paired, localView, nowMs }),
    }
}
