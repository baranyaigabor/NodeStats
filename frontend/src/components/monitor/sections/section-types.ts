/**
 * Types of the panel registry: what a package declares to plug a telemetry view into the host detail, and what
 * its panel component receives.
 * @module
 */
import type { ComponentType } from 'react'
import type { ControlCapability, NodeCapabilityStatus } from '@fullstack-starter/shared'
import type { NodeSection, SectionObservation } from '@/lib/monitor/sections/section-model'
import type { Group } from '../data'
import type { WorkloadTarget } from '../workload-hierarchy'

/**
 * Where a panel is shown.
 * - `node`: a panel of the host overview.
 * - `workload`: a panel of the detail of a selected workload.
 * - `view`: a dedicated top level view with its own tab in the host navigation.
 */
export const SECTION_PLACEMENTS = ['node', 'workload', 'view'] as const

/** One placement of a panel. */
export type SectionPlacement = (typeof SECTION_PLACEMENTS)[number]

/** Props every registered panel component receives. */
export interface SectionPanelProps {
    /** Node the panel belongs to. */
    readonly nodeId: string
    /** Display name of the node, for a panel that asks for a confirmation about it. */
    readonly nodeName?: string
    /** Capability view of the node, `undefined` for a node that never reported one. Controls of a panel explain a denial with it. */
    readonly capabilities?: NodeCapabilityStatus
    /** Latest value of every section the panel declared, keyed by name. A section that never reported is `unknown`. */
    readonly sections: Readonly<Record<string, NodeSection>>
    /** Facts about the last read, to judge how old the sections are with `freshnessAt`. */
    readonly observation?: SectionObservation
    /** Time of this render in epoch milliseconds. It ticks, so ages stay correct without a new read. */
    readonly nowMs: number
    /** Refresh interval of the visible node. */
    readonly refreshIntervalMs: number
    /** Whether the workspace is visible. A panel that polls on its own stops while it is `false`. */
    readonly active: boolean
    /** Selected workload, for the `workload` placement. */
    readonly workload?: WorkloadTarget
    /**
     * Whether the node is the local desktop machine, which is not a node of a server. A panel that only partly needs
     * the server uses it to disable that part, a panel that needs it all sets `requiresServer` instead.
     */
    readonly local?: boolean
}

/** What the host knows when it decides whether a panel applies to a node. */
export interface PanelApplicability {
    /** Platform of the node, for example `macos`, `linux` or `windows`. Absent when the node never reported it. */
    readonly platform?: string
    /** Latest value of every section the panel declared. A section that never reported is `unknown`. */
    readonly sections: Readonly<Record<string, NodeSection>>
}

/** What the lazy loader of a panel resolves to. */
export interface SectionPanelModule {
    readonly default: ComponentType<SectionPanelProps>
}

/** Declaration of one panel. A package registers it with `definePanel` and one line in `panels.ts`. */
export interface SectionPanelDefinition {
    /** Stable kebab case identifier, unique in the registry. It also names the tab of a `view` panel. */
    readonly id: string
    /** Title of the panel. */
    readonly title: string
    /** Navigation group of the node detail the panel belongs to. It orders the panels. */
    readonly group: Group
    /** Where the panel is shown. */
    readonly placement: SectionPlacement
    /**
     * Sections the panel reads, one to eight camel case names. The name `capabilities` is not a section: it stands for
     * the capability view of the node, which the panel receives as `capabilities` and which mounts the panel without data.
     */
    readonly sectionNames: readonly string[]
    /** Extra search terms of the palette entry that jumps to the panel. They never render. */
    readonly keywords?: readonly string[]
    /** Sort key inside the group, lower first. Defaults to `DEFAULT_PANEL_ORDER`. */
    readonly order?: number
    /** Control capability the panel needs. A host that explicitly lacks it shows the panel as permission missing. */
    readonly requiresCapability?: ControlCapability
    /**
     * Whether the panel reads or changes data through the server API of a paired node. The local desktop machine is
     * not a node of a server, so on it the frame says what the panel requires instead of the panel failing to reach
     * a server.
     */
    readonly requiresServer?: boolean
    /**
     * Whether the panel also works on the local desktop machine without a server, through its own transport to the
     * desktop shell. The panel then keeps the local machine as its scope, also while a paired server node exists,
     * and the frame does not ask for a server.
     */
    readonly localTransport?: boolean
    /**
     * Decides whether the panel belongs on this node. A panel that does not apply is not drawn at all, not even
     * its frame, so a Linux server shows no Apple Silicon panel. The host asks only once the sections are read,
     * and a panel without this check always shows.
     */
    readonly appliesTo?: (context: PanelApplicability) => boolean
    /** Loads the component on demand, for example `() => import('./MemoryPanel')`. */
    readonly component: () => Promise<SectionPanelModule>
}

/**
 * Declares a panel and keeps its type exact.
 * @param definition Declaration of the panel.
 */
export function definePanel(definition: SectionPanelDefinition): SectionPanelDefinition {
    return definition
}
