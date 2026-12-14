import { definePanel } from '../sections/section-types'

/** Uptime and TLS checks of a node. Reads the `uptimeChecks` section the agent reports for configured probes. */
export const uptimePanel = definePanel({
    id: 'uptime-checks',
    title: 'Uptime and TLS',
    group: 'network',
    placement: 'node',
    sectionNames: ['uptimeChecks'],
    order: 20,
    component: () => import('./UptimePanel'),
})
