import type { MonitorWorkload, WorkloadActions } from '@fullstack-starter/shared'

export type HostEvent = {
    id: string
    at: number
    kind: 'availability' | 'workload' | 'operation' | 'gap' | 'alert'
    message: string
    workloadId?: string
    from?: number
}

const empty: readonly HostEvent[] = []

/** Owned by one signed-in workspace (or the local-only workspace). */
export class HostEventHistory {
    private hosts = new Map<string, readonly HostEvent[]>()
    private listeners = new Set<() => void>()

    read = (host: string) => this.hosts.get(host) ?? empty

    subscribe = (listener: () => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    record(host: string, ...incoming: HostEvent[]) {
        const previous = this.read(host)
        const seen = new Set(previous.map((event) => event.id))
        const fresh = incoming.filter((event) => {
            if (!Number.isFinite(event.at) || seen.has(event.id)) return false
            seen.add(event.id)
            return true
        })
        if (!fresh.length) return
        this.hosts.delete(host)
        this.hosts.set(host, [...previous, ...fresh].sort((a, b) => a.at - b.at).slice(-200))
        if (this.hosts.size > 64) this.hosts.delete(this.hosts.keys().next().value!)
        for (const listener of this.listeners) listener()
    }
}

type Observation = { at: number; workloads: readonly MonitorWorkload[] }

export function sampleEvents(previous: Observation | null, current: Observation, interval: number): HostEvent[] {
    if (!previous || current.at <= previous.at) return []
    if (current.at - previous.at > Math.max(1000, interval) * 3) {
        return [
            {
                id: 'gap:' + current.at,
                kind: 'gap',
                at: current.at,
                from: previous.at,
                message:
                    'Live observation resumed after a gap. Host and workload states between these observations are unknown.',
            },
        ]
    }
    const before = new Map(previous.workloads.map((item) => [item.id, item.running]))
    return current.workloads.flatMap((item) => {
        const running = before.get(item.id)
        if (running === undefined || running === item.running) return []
        return [
            {
                id: 'workload:' + item.id + ':' + current.at,
                kind: 'workload',
                at: current.at,
                workloadId: item.id,
                message: item.name + (item.running ? ' was observed running.' : ' was observed stopped.'),
            },
        ]
    })
}

export function operationEvent(job: NonNullable<WorkloadActions['job']>, name: string, at: number): HostEvent | null {
    if (job.status === 'queued' || job.status === 'sent') return null
    const result = {
        done: 'accepted by runtime',
        failed: 'failed',
        unavailable: 'unavailable',
        expired: 'expired before delivery',
        unknown: 'outcome unknown',
    }[job.status]
    return {
        id: 'operation:' + job.id + ':' + job.status,
        at,
        kind: 'operation',
        workloadId: job.target,
        message: name + ' · ' + job.operation + ' · ' + result + ' (result observed).',
    }
}
