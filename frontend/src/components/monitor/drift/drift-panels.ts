import { definePanel } from '../sections/section-types'

/**
 * Drift log of a node, its own view. The inventory sections only say whether the latest inventory is partial. Declaring
 * the capability view keeps the view open for a node whose history exists but whose inventory is not reported now. The events live on the server, so the panel sets `requiresServer` and the local desktop machine explains what
 * it needs instead of failing to reach a server.
 */
export const driftLogPanel = definePanel({
    id: 'drift-log',
    title: 'Drift log',
    group: 'system',
    placement: 'view',
    sectionNames: ['inventory', 'workloadInventory', 'capabilities'],
    order: 60,
    requiresServer: true,
    component: () => import('./DriftPanel'),
})
