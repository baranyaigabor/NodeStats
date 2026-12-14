import { definePanel } from '../sections/section-types'

/**
 * Drift log of a node, its own view. The inventory sections only say whether the latest inventory is partial. The
 * `capabilities` section keeps the view open for a node whose history exists but whose inventory is not reported
 * now.
 */
export const driftLogPanel = definePanel({
    id: 'drift-log',
    title: 'Drift log',
    group: 'system',
    placement: 'view',
    sectionNames: ['inventory', 'workloadInventory', 'capabilities'],
    order: 60,
    component: () => import('./DriftPanel'),
})
