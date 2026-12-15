/**
 * Decides, for every panel of the host detail, which node it reads and which capability view it is told. The
 * panels read the node the host detail shows. On the local desktop machine the panels that work through the server
 * read the paired server node instead, and the panels that read the capability view get the one derived from the
 * `capabilities` section of the local collector.
 * @module
 */
import type { NodeCapabilityStatus } from '@fullstack-starter/shared'
import type { SectionsResource } from '@/lib/monitor/sections/section-resource'
import { panelAccess } from './panel-access'
import { readsPairedHost, serverBackedScope, type PairableScope } from './paired-host'
import type { SectionPanelDefinition } from './section-types'

/** What the host detail needs to know about the node to place its panels. */
export interface PanelScope extends PairableScope {
    readonly platform?: string
}

/** What one panel of the host detail reads and is told. */
export interface PanelContext<Scope extends PanelScope = PanelScope> {
    /** Id of the node the host detail shows, which names the frame of the panel. */
    readonly hostNodeId: string
    /** Scope the panel reads: the shown node, or the paired server node for a panel that works through the server. */
    readonly scope: Scope
    readonly resource: SectionsResource
    /** Capability view handed to the panel as a prop. */
    readonly capabilities?: NodeCapabilityStatus
    readonly nowMs: number
}

/** The data the host detail has read, from which every panel takes its part. */
export interface PanelSources {
    /** Sections of the node the host detail shows. */
    readonly own: SectionsResource
    /** Sections of the paired server node, read only while a panel needs them. */
    readonly paired: SectionsResource
    /** Capability view derived from the local collector, `undefined` for a server node. */
    readonly localView?: NodeCapabilityStatus
    readonly nowMs: number
}

/**
 * The scope a panel reads.
 * @param definition Declaration of the panel.
 * @param scope Scope of the host detail.
 */
export function panelScopeOf<Scope extends PanelScope>(definition: SectionPanelDefinition, scope: Scope): Scope {
    return readsPairedHost(definition, scope) ? serverBackedScope(scope) : scope
}

/**
 * The panels the capability gate does not hide.
 * @param panels Panels of the placement.
 * @param scope Scope of the host detail.
 */
export function accessiblePanels(
    panels: readonly SectionPanelDefinition[],
    scope: PanelScope,
): readonly SectionPanelDefinition[] {
    return panels.filter(
        (definition) => panelAccess(definition, panelScopeOf(definition, scope).capabilities).kind !== 'hidden',
    )
}

/**
 * Whether any panel needs the sections of one of the two sources.
 * @param panels Panels the capability gate does not hide.
 * @param scope Scope of the host detail.
 * @param paired `true` for the paired server node, `false` for the node the host detail shows.
 */
export function needsSource(panels: readonly SectionPanelDefinition[], scope: PanelScope, paired: boolean): boolean {
    return panels.some(
        (definition) =>
            readsPairedHost(definition, scope) === paired &&
            panelAccess(definition, panelScopeOf(definition, scope).capabilities).kind === 'allowed',
    )
}

/**
 * Builds the context of one panel.
 * @param definition Declaration of the panel.
 * @param scope Scope of the host detail.
 * @param sources The data the host detail has read.
 */
export function buildPanelContext<Scope extends PanelScope>(
    definition: SectionPanelDefinition,
    scope: Scope,
    { own, paired, localView, nowMs }: PanelSources,
): PanelContext<Scope> {
    const resource = readsPairedHost(definition, scope) ? paired : own
    const effective = panelScopeOf(definition, scope)
    return {
        hostNodeId: scope.nodeId,
        scope: effective,
        resource,
        capabilities: effective.local ? localView : effective.capabilities,
        nowMs: Math.max(nowMs, resource.observation?.fetchedAt ?? 0),
    }
}
