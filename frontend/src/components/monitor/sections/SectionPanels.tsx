'use client'

import { Suspense } from 'react'
import type { NodeCapabilityStatus } from '@fullstack-starter/shared'
import { sectionByName, type SectionsResource } from '@/lib/monitor/sections/section-resource'
import { useNodeSections } from '@/lib/monitor/sections/use-node-sections'
import type { HostView } from '../monitor-queries'
import type { WorkloadTarget } from '../workload-hierarchy'
import PanelErrorBoundary from './PanelErrorBoundary'
import { panelAccess } from './panel-access'
import { readsCapabilityView, storedSectionNames } from './capability-view'
import { panelElementId } from './panel-palette'
import { lazyPanelComponent, resetLazyPanel } from './panel-lazy'
import { panelRegistry, type PanelRegistry } from './registry'
import { revealPanel } from './reveal-panel'
import { deniedSummary, serverRequiredSummary, summarizePanel } from './section-status-model'
import { sectionViewPanelId } from './section-view'
import type { SectionPanelDefinition, SectionPanelProps, SectionPlacement } from './section-types'
import SectionPanelFrame, { PanelSkeleton } from './SectionPanelFrame'
import { useNow } from './use-now'
import { usePanelPalette } from './use-panel-palette'

/** What the host detail knows about the node and passes to every panel placement. */
export interface SectionHostScope {
    readonly nodeId: string
    /** Name of the node, for the palette entries of its panels. */
    readonly nodeName?: string
    /** Whether the node is the local desktop machine, whose sections come from the desktop shell. */
    readonly local: boolean
    /** Platform of the node, for panels that exist on one platform only. */
    readonly platform?: string
    /** Capability view of the node, `undefined` for a node that never reported one. */
    readonly capabilities?: NodeCapabilityStatus
    /** Whether the workspace is visible. Nothing is read while it is not. */
    readonly active: boolean
    /** Refresh interval of the visible node. */
    readonly refreshIntervalMs: number
    /** Selected workload, for the `workload` placement. */
    readonly workload?: WorkloadTarget
}

interface SectionPanelsProps extends SectionHostScope {
    readonly placement: SectionPlacement
    /** Shows only this panel, for the view of a `view` panel. */
    readonly panelId?: string
    /** Registry to read. Tests pass their own. */
    readonly registry?: PanelRegistry
}

interface PanelContext {
    readonly scope: SectionHostScope
    readonly resource: SectionsResource
    readonly nowMs: number
}

function LoadedPanel({ definition, props }: { definition: SectionPanelDefinition; props: SectionPanelProps }) {
    const Panel = lazyPanelComponent(definition)
    return <Panel {...props} />
}

function panelProps(definition: SectionPanelDefinition, { scope, resource, nowMs }: PanelContext): SectionPanelProps {
    return {
        nodeId: scope.nodeId,
        nodeName: scope.nodeName,
        capabilities: scope.capabilities,
        sections: Object.fromEntries(
            storedSectionNames(definition).map((name) => [name, sectionByName(resource.sections, name)]),
        ),
        observation: resource.observation,
        nowMs,
        refreshIntervalMs: scope.refreshIntervalMs,
        active: scope.active,
        workload: scope.workload,
        local: scope.local,
    }
}

function appliesToNode(definition: SectionPanelDefinition, context: PanelContext): boolean {
    if (definition.appliesTo === undefined) return true
    if (context.resource.status !== 'ready') return false
    const { sections } = panelProps(definition, context)
    return definition.appliesTo({ platform: context.scope.platform, sections })
}

function RegisteredPanel({ definition, context }: { definition: SectionPanelDefinition; context: PanelContext }) {
    const access = panelAccess(definition, context.scope.capabilities)
    const elementId = panelElementId(context.scope.nodeId, definition.id)
    if (definition.requiresServer && context.scope.local) {
        return <SectionPanelFrame title={definition.title} summary={serverRequiredSummary()} elementId={elementId} />
    }
    if (access.kind === 'hidden') return null
    if (access.kind === 'denied') {
        const summary = deniedSummary(access.reason, definition.requiresCapability)
        return <SectionPanelFrame title={definition.title} summary={summary} elementId={elementId} />
    }
    const props = panelProps(definition, context)
    const summary = summarizePanel({
        sections: Object.values(props.sections),
        resource: context.resource.status,
        error: context.resource.error,
        observation: context.resource.observation,
        nowMs: context.nowMs,
        capability: definition.requiresCapability,
        mountsWithoutData: readsCapabilityView(definition),
    })
    return (
        <SectionPanelFrame title={definition.title} summary={summary} elementId={elementId}>
            <PanelErrorBoundary panelId={definition.id} onReset={() => resetLazyPanel(definition)}>
                <Suspense fallback={<PanelSkeleton title={definition.title} />}>
                    <LoadedPanel definition={definition} props={props} />
                </Suspense>
            </PanelErrorBoundary>
        </SectionPanelFrame>
    )
}

function SectionPanelList({
    panels,
    scope,
    placement,
    registry,
}: {
    panels: readonly SectionPanelDefinition[]
    scope: SectionHostScope
    placement: SectionPlacement
    registry: PanelRegistry
}) {
    const accessible = panels.filter((definition) => panelAccess(definition, scope.capabilities).kind !== 'hidden')
    const needsData = accessible.some((definition) => panelAccess(definition, scope.capabilities).kind === 'allowed')
    const resource = useNodeSections(scope.nodeId, {
        enabled: scope.active && needsData,
        refreshMs: scope.refreshIntervalMs,
        local: scope.local,
    })
    const nowMs = useNow(scope.active)
    const context: PanelContext = { scope, resource, nowMs: Math.max(nowMs, resource.observation?.fetchedAt ?? 0) }
    const offered = accessible.filter((definition) => appliesToNode(definition, context))
    usePanelPalette({
        nodeId: scope.nodeId,
        nodeName: scope.nodeName,
        placement,
        registry,
        panelIds: offered.map(({ id }) => id),
        reveal: ({ id }) => revealPanel(scope.nodeId, id),
    })
    return offered.map((definition) => (
        <RegisteredPanel key={`${scope.nodeId}:${definition.id}`} definition={definition} context={context} />
    ))
}

/**
 * Renders the registered panels of one placement in the host detail. It renders nothing, reads nothing and
 * reserves no space while no panel is registered for the placement, so an empty registry changes no layout.
 * Every panel sits in its own frame and its own error boundary, and its code loads only once it has data.
 * @param props.placement Which panels to show.
 * @param props.panelId Shows only the panel with this id.
 * @param props.registry Registry to read, the application registry by default.
 */
export function SectionPanels({ placement, panelId, registry = panelRegistry, ...scope }: SectionPanelsProps) {
    const panels = registry
        .forPlacement(placement)
        .filter((definition) => panelId === undefined || definition.id === panelId)
    if (panels.length === 0) return null
    return <SectionPanelList panels={panels} scope={scope} placement={placement} registry={registry} />
}

/**
 * Renders the panel of the selected host view when that view is a registered top level view, and nothing
 * for every built in view.
 * @param props.view The selected host view.
 * @param props.registry Registry to read, the application registry by default.
 */
export function SectionViewPanel({
    view,
    registry,
    ...scope
}: SectionHostScope & { view: HostView; registry?: PanelRegistry }) {
    const panelId = sectionViewPanelId(view)
    if (panelId === undefined) return null
    return <SectionPanels placement='view' panelId={panelId} registry={registry} {...scope} />
}
