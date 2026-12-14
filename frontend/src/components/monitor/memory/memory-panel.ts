import { definePanel } from '../sections/section-types'
import { MEMORY_BREAKDOWN_SECTION } from './memory-model'

/** Panel with the memory treemap and its drill-down into containers and processes. */
export const memoryBreakdownPanel = definePanel({
    id: 'memory-breakdown',
    title: 'Memory breakdown',
    group: 'memory',
    placement: 'node',
    sectionNames: [MEMORY_BREAKDOWN_SECTION],
    keywords: ['treemap', 'ram', 'cache', 'containers', 'processes', 'physical memory'],
    order: 20,
    component: () => import('./MemoryBreakdownPanel'),
})
