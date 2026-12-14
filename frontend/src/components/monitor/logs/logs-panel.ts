/**
 * Registration of the live log in the panel registry. The panel belongs to the detail of a selected workload and
 * needs the `logRead` capability. It declares the capability view of the node and no stored section, so the panel
 * mounts as soon as the host is known, and the stream itself says whether the agent can serve the log.
 * @module
 */
import { definePanel } from '../sections/section-types'

/** Panel with the live log of a container or pod. */
export const logsPanel = definePanel({
    id: 'workload-logs',
    title: 'Logs',
    group: 'system',
    placement: 'workload',
    sectionNames: ['capabilities'],
    requiresCapability: 'logRead',
    order: 90,
    component: () => import('./LogsPanel'),
})
