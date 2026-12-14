import { definePanel } from '../sections/section-types'

/** Listening ports of a node, its own view. Reads the opt-in `listeners` section and the capability view of the node. */
export const listeningPortsPanel = definePanel({
    id: 'listening-ports',
    title: 'Listening ports',
    group: 'network',
    placement: 'view',
    sectionNames: ['listeners', 'capabilities'],
    order: 30,
    component: () => import('./ListenersPanel'),
})

/** VPN and mesh peers of a node. Reads the opt-in `meshVpn` section and the capability view of the node. */
export const meshVpnPanel = definePanel({
    id: 'mesh-vpn',
    title: 'VPN and mesh',
    group: 'network',
    placement: 'node',
    sectionNames: ['meshVpn', 'capabilities'],
    order: 40,
    component: () => import('./MeshVpnPanel'),
})

/** Login and audit events of a node on Linux, macOS or Windows. Reads the opt-in `authEvents` section and the capability view of the node. */
export const auditEventsPanel = definePanel({
    id: 'audit-events',
    title: 'Audit events',
    group: 'network',
    placement: 'view',
    sectionNames: ['authEvents', 'capabilities'],
    order: 50,
    component: () => import('./AuditEventsPanel'),
})
