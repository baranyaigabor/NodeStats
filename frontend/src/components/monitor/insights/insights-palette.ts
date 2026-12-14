import type { NodeCapabilityStatus } from '@fullstack-starter/shared'
import type { PaletteAvailability, PaletteEntry, PaletteIconKey } from '@/components/palette/palette-types'
import type { HostView } from '../monitor-queries'
import { driftLogPanel } from '../drift/drift-panels'
import { auditEventsPanel, listeningPortsPanel, meshVpnPanel } from '../network/network-panels'
import { panelAccess } from '../sections/panel-access'
import { sectionViewKey } from '../sections/section-view'
import type { SectionPanelDefinition } from '../sections/section-types'
import { serviceMapPanel } from '../service-map/service-map-panels'
import { uptimePanel } from '../uptime/uptime-panels'
import { workloadDeepPanel } from '../workload-deep/workload-deep-panels'

/** Badge of every entry. */
export const INSIGHT_PALETTE_BADGE = 'Host panel'

const ENABLED: PaletteAvailability = { enabled: true }
const NO_WORKLOAD: PaletteAvailability = {
    enabled: false,
    code: 'unsupported',
    reason: 'Open a workload first. This panel shows the detail of the selected workload.',
}
const SUBTITLE_SEPARATOR = ' · '

/** How one panel is found in the palette: its icon and the words that lead to it. */
interface PanelPaletteInfo {
    readonly icon: PaletteIconKey
    readonly keywords: readonly string[]
}

/** The panels these entries jump to, with the search words of each. */
export const INSIGHT_PANELS: readonly {
    readonly definition: SectionPanelDefinition
    readonly info: PanelPaletteInfo
}[] = [
    {
        definition: listeningPortsPanel,
        info: { icon: 'link', keywords: ['ports', 'listeners', 'sockets', 'exposure', 'listening', 'tcp', 'udp'] },
    },
    {
        definition: meshVpnPanel,
        info: { icon: 'link', keywords: ['vpn', 'mesh', 'tailscale', 'wireguard', 'peers', 'zerotier', 'tunnel'] },
    },
    {
        definition: auditEventsPanel,
        info: {
            icon: 'events',
            keywords: ['audit', 'logins', 'ssh', 'sudo', 'sessions', 'authentication', 'security'],
        },
    },
    {
        definition: uptimePanel,
        info: { icon: 'events', keywords: ['uptime', 'checks', 'tls', 'certificate', 'https', 'latency', 'probe'] },
    },
    {
        definition: driftLogPanel,
        info: { icon: 'events', keywords: ['drift', 'changes', 'inventory', 'baseline', 'packages', 'config'] },
    },
    {
        definition: serviceMapPanel,
        info: { icon: 'workloads', keywords: ['service map', 'topology', 'graph', 'dependencies', 'network map'] },
    },
    {
        definition: workloadDeepPanel,
        info: { icon: 'workload', keywords: ['oom', 'crashloop', 'restarts', 'exit code', 'pvc', 'claims', 'image'] },
    },
]

/** What the entries need to know about the open node and how to move around. */
export interface InsightPaletteSource {
    readonly node: { readonly id: string; readonly name: string }
    readonly folderName?: string
    readonly capabilities: NodeCapabilityStatus | undefined
    /** Whether a workload is selected in the node detail. */
    workloadOpen(): boolean
    /** Opens a host view of the node. */
    openView(view: HostView): void
    /** Scrolls the frame of a panel into view. */
    scrollTo(title: string): void
}

function availabilityOf(definition: SectionPanelDefinition, source: InsightPaletteSource): PaletteAvailability {
    const access = panelAccess(definition, source.capabilities)
    if (access.kind === 'denied') return { enabled: false, code: 'capability-missing', reason: access.reason }
    if (definition.placement === 'workload' && !source.workloadOpen()) return NO_WORKLOAD
    return ENABLED
}

function runOf(definition: SectionPanelDefinition, source: InsightPaletteSource): void {
    switch (definition.placement) {
        case 'view':
            source.openView(sectionViewKey(definition.id))
            return
        case 'node':
            source.openView('overview')
            source.scrollTo(definition.title)
            return
        case 'workload':
            source.scrollTo(definition.title)
            return
        default: {
            const unreachable: never = definition.placement
            return unreachable
        }
    }
}

/**
 * Builds the palette entries that jump to the insight panels of one node. A panel the host never offers has no entry.
 * A panel that needs a capability the host lacks stays listed and says why it cannot be opened.
 * @param source The open node and the way to move around in it.
 */
export function insightPanelEntries(source: InsightPaletteSource): PaletteEntry[] {
    return INSIGHT_PANELS.filter(
        ({ definition }) => panelAccess(definition, source.capabilities).kind !== 'hidden',
    ).map(({ definition, info }) => ({
        id: `panel:${definition.id}:${source.node.id}`,
        kind: 'view',
        title: definition.title,
        subtitle: [source.node.name, source.folderName].filter(Boolean).join(SUBTITLE_SEPARATOR),
        badge: INSIGHT_PALETTE_BADGE,
        keywords: info.keywords,
        icon: info.icon,
        availability: () => availabilityOf(definition, source),
        run: () => runOf(definition, source),
    }))
}
