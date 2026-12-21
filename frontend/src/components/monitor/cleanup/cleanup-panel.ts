import { CleanupInventorySectionSchema } from '@fullstack-starter/shared'
import { appliesWhenReported } from '../sections/panel-applicability'
import { definePanel } from '../sections/section-types'

/** Name of the section the agent reports its cleanup inventory in. */
export const CLEANUP_INVENTORY_SECTION = 'cleanupInventory'

/**
 * Panel with the cleanup wizard. It applies once the host reports the `cleanupInventory` section, and does not
 * declare a required capability, so a host that does not allow cleanup keeps the inventory and the disabled
 * dry run with the reason. A server node is cleaned through the server. The local desktop machine is cleaned
 * through the desktop shell (`localTransport`), also while the app is signed in.
 */
export const cleanupPanel = definePanel({
    id: 'cleanup',
    title: 'Cleanup',
    group: 'storage',
    placement: 'node',
    sectionNames: [CLEANUP_INVENTORY_SECTION],
    keywords: ['cleanup', 'prune', 'unused', 'images', 'volumes', 'disk space', 'docker'],
    order: 80,
    requiresServer: true,
    localTransport: true,
    appliesTo: ({ sections }) =>
        appliesWhenReported(sections[CLEANUP_INVENTORY_SECTION], CleanupInventorySectionSchema, () => true),
    component: () => import('./CleanupWizard'),
})
