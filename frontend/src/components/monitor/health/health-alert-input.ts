import { HEALTH_ALERTABLE_CHECK_IDS, HardwareHealthSectionSchema } from '@fullstack-starter/shared'
import type { NodeHealthCheck } from '@fullstack-starter/shared/workspace-panel'
import { HEALTH_SECTION } from './health-model'

/**
 * Extracts the checks the alert rules watch from the `hardwareHealth` section of a local snapshot, in the shape the
 * device alert evaluator reads.
 * @param sections Sections of the local snapshot by name, or undefined in a shell that predates them.
 * @returns The alertable checks, or undefined when the machine reported no readable health section.
 */
export function localHealthChecks(sections: Record<string, unknown> | undefined): NodeHealthCheck[] | undefined {
    const parsed = HardwareHealthSectionSchema.safeParse(sections?.[HEALTH_SECTION])
    if (!parsed.success || parsed.data.checks === undefined) return undefined
    return parsed.data.checks
        .filter(({ id }) => (HEALTH_ALERTABLE_CHECK_IDS as readonly string[]).includes(id))
        .map(({ id, verdict, reason }) => ({ id, verdict, ...(reason === undefined ? {} : { reason }) }))
}
