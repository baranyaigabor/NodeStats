import { NodeDriftSchema, type DriftCategory, type DriftEvent } from '@fullstack-starter/shared'
import type { HostEvent } from './host-events'

/**
 * Prefix of the ids of the host events that come from the drift log, so the timeline can tell them apart. The
 * presentation of the timeline tests the same prefix.
 */
export const DRIFT_EVENT_PREFIX = 'drift:'

export const categoryLabels: Record<DriftCategory, string> = {
    os: 'Operating system',
    kernel: 'Kernel',
    cpu: 'CPU',
    memory: 'Memory',
    disk: 'Disk',
    engine: 'Container engine',
    kubernetes: 'Kubernetes workload',
    docker: 'Docker container',
}

function valueText(value: string | null): string {
    return value === null ? 'unknown' : value
}

/**
 * Describes one recorded configuration change as a sentence of the host timeline.
 * @param event Change from the drift log.
 */
export function describeDriftEvent(event: DriftEvent): string {
    const subject = [categoryLabels[event.category], event.subject].filter(Boolean).join(' ')
    switch (event.change) {
        case 'changed':
            return `${subject} · ${event.attribute}: ${valueText(event.oldValue)} → ${valueText(event.newValue)}.`
        case 'added':
            return `${subject} · ${event.attribute} was added${event.newValue === null ? '' : ': ' + event.newValue}.`
        case 'removed':
            return `${subject} · ${event.attribute} was removed${event.oldValue === null ? '' : ': ' + event.oldValue}.`
        default: {
            const unreachable: never = event.change
            return unreachable
        }
    }
}

/**
 * Maps the drift log of a node to host events. A change of the workload inventory is a workload event, every other
 * change is shown as an operation on the host. The ids are stable, so the history deduplicates a repeated read.
 * @param events Changes from the drift log.
 */
export function driftHostEvents(events: readonly DriftEvent[]): HostEvent[] {
    return events.flatMap((event) => {
        const at = Date.parse(event.detectedAt)
        if (!Number.isFinite(at)) return []
        return [
            {
                id: DRIFT_EVENT_PREFIX + event.id,
                at,
                kind: event.scope === 'workloads' ? 'workload' : 'operation',
                message: describeDriftEvent(event),
            } satisfies HostEvent,
        ]
    })
}

/**
 * Reads the answer of the drift route of a node as host events. An answer that does not match the contract is
 * ignored, so a server of another version never breaks the timeline.
 * @param body Parsed JSON body of the response.
 */
export function parseDriftHostEvents(body: unknown): HostEvent[] {
    const parsed = NodeDriftSchema.safeParse(body)
    return parsed.success ? driftHostEvents(parsed.data.events) : []
}
