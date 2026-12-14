import { ProcessSampleSchema } from '@fullstack-starter/shared'
import { appliesWhenReported } from '../sections/panel-applicability'
import { definePanel } from '../sections/section-types'

/** Name of the section the agent reports its busiest processes in. */
export const PROCESS_SAMPLE_SECTION = 'processSample'

/**
 * Panel to choose which processes of a host have their memory growth followed. It applies once the host
 * reports the `processSample` section, which only a host that shares its tasks does.
 */
export const processWatchPanel = definePanel({
    id: 'watched-processes',
    title: 'Watched processes',
    group: 'memory',
    placement: 'node',
    sectionNames: [PROCESS_SAMPLE_SECTION],
    keywords: ['process', 'memory growth', 'leak', 'watch', 'anomaly'],
    order: 90,
    requiresServer: true,
    appliesTo: ({ sections }) => appliesWhenReported(sections[PROCESS_SAMPLE_SECTION], ProcessSampleSchema, () => true),
    component: () => import('./WatchedProcessesPanel'),
})
