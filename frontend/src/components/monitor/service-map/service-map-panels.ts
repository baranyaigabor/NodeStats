import { definePanel } from '../sections/section-types'

/**
 * Service map of a node, its own view. The canonical graph comes from the server, and the `serviceMap` section is the
 * live report of the agent it falls back to. Declaring the capability view keeps the view open for a node that
 * never delivered a map, so it can say so.
 */
export const serviceMapPanel = definePanel({
    id: 'service-map',
    title: 'Service map',
    group: 'network',
    placement: 'view',
    sectionNames: ['serviceMap', 'capabilities'],
    order: 70,
    component: () => import('./ServiceMapPanel'),
})
