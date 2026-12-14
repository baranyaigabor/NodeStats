import { appliesWhenReported } from '../sections/panel-applicability'
import { definePanel } from '../sections/section-types'
import {
    FAILED_SERVICES_SCHEMA,
    FAILED_SERVICES_SECTION,
    OS_LIMITS_SCHEMA,
    OS_LIMITS_SECTION,
    osLimitsHasContent,
} from './os-limits-model'

/** Panel with inode and file descriptor usage against their limits. */
export const osLimitsPanel = definePanel({
    id: 'os-limits',
    title: 'OS limits',
    group: 'system',
    placement: 'node',
    sectionNames: [OS_LIMITS_SECTION],
    keywords: ['inode', 'inodes', 'file descriptors', 'fd', 'ulimit', 'limits'],
    order: 20,
    appliesTo: ({ sections }) => appliesWhenReported(sections[OS_LIMITS_SECTION], OS_LIMITS_SCHEMA, osLimitsHasContent),
    component: () => import('./OsLimitsPanel'),
})

/** Panel with the services that failed or keep restarting. */
export const failedServicesPanel = definePanel({
    id: 'failed-services',
    title: 'Failed services',
    group: 'system',
    placement: 'node',
    sectionNames: [FAILED_SERVICES_SECTION],
    keywords: ['systemd', 'launchd', 'units', 'crash', 'restarting', 'services'],
    order: 30,
    appliesTo: ({ sections }) =>
        appliesWhenReported(sections[FAILED_SERVICES_SECTION], FAILED_SERVICES_SCHEMA, () => true),
    component: () => import('./FailedServicesPanel'),
})
