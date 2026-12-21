import { appliesWhenReported } from '../sections/panel-applicability'
import { definePanel } from '../sections/section-types'
import { HEALTH_SCHEMA, HEALTH_SECTION, healthHasContent } from './health-model'

/** Panel with the health report of the machine: drives, battery, memory errors, thermals and fans. */
export const hardwareHealthPanel = definePanel({
    id: 'hardware-health',
    title: 'Hardware health',
    group: 'system',
    placement: 'node',
    sectionNames: [HEALTH_SECTION],
    keywords: ['smart', 'ssd', 'wear', 'battery', 'ecc', 'fans', 'thermal', 'machine check', 'disk errors', 'health'],
    order: 5,
    appliesTo: ({ sections }) => appliesWhenReported(sections[HEALTH_SECTION], HEALTH_SCHEMA, healthHasContent),
    component: () => import('./HardwareHealthPanel'),
})
