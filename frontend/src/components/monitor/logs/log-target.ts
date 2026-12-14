/**
 * Decides which workload a log view can read. Only containers and pods have a log, so a group of workloads, such as
 * a Compose project or a namespace, offers its members, and a virtual machine explains why there is none.
 * @module
 */
import { WorkloadTargetSchema, type MonitorWorkload } from '@fullstack-starter/shared'

/** Most members a group offers in the picker. */
export const LOG_TARGET_MAX_CHOICES = 50

/** One workload whose log can be streamed. */
export interface LogTarget {
    /** Identifier the log endpoint takes as `target`. */
    readonly id: string
    readonly name: string
    readonly kind: MonitorWorkload['kind']
}

/** What the view can do for the selected workload. */
export type LogTargetResolution =
    | { readonly kind: 'ready'; readonly target: LogTarget }
    | { readonly kind: 'choose'; readonly choices: readonly LogTarget[] }
    | { readonly kind: 'unavailable'; readonly reason: string }

type WorkloadLike = Pick<MonitorWorkload, 'id' | 'name' | 'kind' | 'level'> & {
    readonly members?: readonly MonitorWorkload[]
}

function asTarget(workload: Pick<MonitorWorkload, 'id' | 'name' | 'kind'>): LogTarget | undefined {
    return WorkloadTargetSchema.safeParse(workload.id).success
        ? { id: workload.id, name: workload.name, kind: workload.kind }
        : undefined
}

function isGroup(workload: Pick<MonitorWorkload, 'level'>): boolean {
    return workload.level !== undefined && workload.level !== 'Kubernetes container'
}

/**
 * Resolves the selected workload to a log target.
 * @param workload The workload selected in the host detail, if any.
 * @returns The target to stream, the members of a group to choose from, or the reason there is nothing to read.
 */
export function resolveLogTarget(workload: WorkloadLike | undefined): LogTargetResolution {
    if (workload === undefined) {
        return { kind: 'unavailable', reason: 'Select a container or pod to read its log.' }
    }
    const target = isGroup(workload) ? undefined : asTarget(workload)
    if (target) return { kind: 'ready', target }
    const choices = (workload.members ?? [])
        .map(asTarget)
        .filter((member): member is LogTarget => member !== undefined)
        .slice(0, LOG_TARGET_MAX_CHOICES)
    if (choices.length > 0) return { kind: 'choose', choices }
    if (workload.kind === 'vm') {
        return { kind: 'unavailable', reason: 'Virtual machines have no log to stream.' }
    }
    if ((workload.members ?? []).length > 0) {
        return { kind: 'unavailable', reason: 'None of the members of this group has a log to stream.' }
    }
    return { kind: 'unavailable', reason: 'This workload has no log to stream.' }
}
