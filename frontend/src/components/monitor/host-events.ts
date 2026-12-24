import type { MonitorWorkload, WorkloadActions } from '@fullstack-starter/shared'

export type HostEvent = {
    id: string
    at: number
    kind: 'availability' | 'workload' | 'operation' | 'gap' | 'alert'
    message: string
    workloadId?: string
    from?: number
    /** Event data of an alert, read for `data.evidence` when the event is shown. */
    data?: Record<string, unknown>
}

const empty: readonly HostEvent[] = []

const retention = 30 * 86_400_000
const validKinds = ['availability', 'workload', 'operation', 'gap', 'alert']

function readHostEvents(raw: string | null, now: number): HostEvent[] {
    try {
        const value: unknown = JSON.parse(raw ?? '[]')
        if (!Array.isArray(value)) return []
        return value
            .slice(-200)
            .filter(
                (event): event is HostEvent =>
                    event &&
                    typeof event.id === 'string' &&
                    typeof event.message === 'string' &&
                    validKinds.includes(event.kind) &&
                    Number.isFinite(event.at) &&
                    event.at >= now - retention &&
                    event.at <= 8.64e15 &&
                    (event.from === undefined || (Number.isFinite(event.from) && Math.abs(event.from) <= 8.64e15)),
            )
    } catch {
        return []
    }
}

/** Owned by one signed-in workspace (or the local-only workspace). */
export class HostEventHistory {
    private hosts = new Map<string, readonly HostEvent[]>()
    private listeners = new Set<() => void>()

    private readonly storageKey?: string

    constructor(storageKey?: string) {
        this.storageKey = storageKey
    }

    private key(host: string) {
        return this.storageKey ? this.storageKey + ':' + encodeURIComponent(host) : undefined
    }

    read = (host: string) => {
        const cached = this.hosts.get(host)
        if (cached) return cached
        const key = this.key(host)
        if (!key || typeof window === 'undefined') return empty
        try {
            const saved = readHostEvents(localStorage.getItem(key), Date.now())
            this.hosts.set(host, saved.length ? saved : empty)
            return this.hosts.get(host)!
        } catch {
            return empty
        }
    }

    private revision = 0

    version = () => this.revision

    private publish() {
        this.revision++
        for (const listener of this.listeners) listener()
    }

    private sync = (event: StorageEvent) => {
        if (!this.storageKey || !event.key?.startsWith(this.storageKey + ':')) return
        try {
            const host = decodeURIComponent(event.key.slice(this.storageKey.length + 1))
            if (!this.hosts.has(host)) return
            this.hosts.delete(host)
            this.publish()
        } catch {
            // Ignore keys written by another application.
        }
    }

    subscribe = (listener: () => void) => {
        if (!this.listeners.size && this.storageKey && typeof window !== 'undefined')
            window.addEventListener('storage', this.sync)
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
            if (!this.listeners.size && this.storageKey && typeof window !== 'undefined')
                window.removeEventListener('storage', this.sync)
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
        const key = this.key(host)
        if (key && typeof window !== 'undefined') {
            try {
                const merged = new Map(
                    [...readHostEvents(localStorage.getItem(key), Date.now()), ...this.read(host)]
                        .filter((event) => event.at >= Date.now() - retention)
                        .map((event) => [event.id, event]),
                )
                const persisted = [...merged.values()].sort((a, b) => a.at - b.at).slice(-200)
                localStorage.setItem(key, JSON.stringify(persisted))
                this.hosts.set(host, persisted)
            } catch {
                // In-memory observation continues when device storage is full or unavailable.
            }
        }
        this.publish()
    }
}

const journals = new Map<string, HostEventHistory>()

export function workspaceHostEventHistory(user?: string | null): HostEventHistory {
    if (typeof window === 'undefined') return new HostEventHistory()
    const key = 'nodestats:host-events:' + encodeURIComponent(user ? 'user:' + user : 'local')
    let journal = journals.get(key)
    if (!journal) {
        journal = new HostEventHistory(key)
        journals.set(key, journal)
    }
    return journal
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
