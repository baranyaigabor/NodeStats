import { definePanel } from '../sections/section-types'

/**
 * Deep detail of the selected workload: container exits next to the current waiting reason, recreated containers,
 * measured volume claim usage and the opt-in registry freshness of its images. It is shown in the detail of a
 * workload, not in the host overview.
 */
export const workloadDeepPanel = definePanel({
    id: 'workload-deep',
    title: 'Workload deep detail',
    group: 'system',
    placement: 'workload',
    sectionNames: ['workloadDeep', 'imageFreshness', 'workloadInventory'],
    order: 20,
    component: () => import('./WorkloadDeepPanel'),
})
