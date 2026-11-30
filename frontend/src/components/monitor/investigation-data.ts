import type { MonitorMetric, MonitorSeries } from '@fullstack-starter/shared'

export const hostViews = ['overview', 'workloads', 'events', 'investigate'] as const
export type HostView = (typeof hostViews)[number]
export function workspaceTreePath(fleetOpen: boolean) {
    return fleetOpen ? '/tree?summary=1' : '/tree'
}
export function historyKeyBatches(keys: string[]) {
    const batches: string[][] = []
    for (let i = 0; i < keys.length; i += 24) batches.push(keys.slice(i, i + 24))
    return batches
}
export const sensorFamilies = {
    CPU: ['Host CPU', 'Logical core heatmap'],
    Environment: ['Temperature', 'Fan speed', 'Power', 'Energy counter', 'Estimated session energy'],
    Memory: [
        'Memory utilization',
        'Memory size',
        'Linux memory pressure',
        'macOS pressure level',
        'Swap used',
        'Swap in',
        'Swap out',
    ],
    Storage: ['Volume usage', 'Volume size', 'Read throughput', 'Write throughput', 'Read latency', 'Write latency'],
    Network: [
        'Receive throughput',
        'Transmit throughput',
        'Receive errors',
        'Transmit errors',
        'Receive drops',
        'Transmit drops',
    ],
    Workloads: [
        'CPU cores',
        'Memory used',
        'CPU share of host',
        'Memory share of host',
        'CPU share of allocation',
        'Memory share of allocation',
    ],
    Availability: ['Observed OS uptime'],
} as const
export type Family = keyof typeof sensorFamilies
const metricChannels: Record<string, string> = {
    'memory.usage': 'Memory utilization',
    'memory.used': 'Memory size',
    'memory.total': 'Memory size',
    'memory.pressure': 'Linux memory pressure',
    'memory.pressure.level': 'macOS pressure level',
    'memory.swap': 'Swap used',
    'memory.swap.in': 'Swap in',
    'memory.swap.out': 'Swap out',
    'system.uptime': 'Observed OS uptime',
    'network.download': 'Receive throughput',
    'network.upload': 'Transmit throughput',
}
const interfaceChannels: Record<string, string> = {
    rx: 'Receive throughput',
    tx: 'Transmit throughput',
    rx_errors: 'Receive errors',
    tx_errors: 'Transmit errors',
    rx_drops: 'Receive drops',
    tx_drops: 'Transmit drops',
}
export function sensorChannel(m: MonitorMetric): string | undefined {
    const k = m.key
    if (k.startsWith('workload.')) {
        const channel = workloadShareChannels[k.split('.').slice(-2).join('.')]
        if (channel) return channel
    }
    if (k.startsWith('workload.') && k.endsWith('.cpu.used')) return 'CPU cores'
    if (k.startsWith('workload.') && k.endsWith('.memory.used')) return 'Memory used'
    if (k === 'cpu.usage') return 'Host CPU'
    if (/^cpu\.core\.\d+$/.test(k)) return 'Logical core heatmap'
    if (m.group === 'temperature' && m.unit === '°C') return 'Temperature'
    if (m.unit.toLowerCase() === 'rpm') return 'Fan speed'
    if (m.group === 'power' && m.unit === 'W') return 'Power'
    if (m.group === 'power' && m.unit === 'Wh')
        return k.endsWith('.energy') ? 'Estimated session energy' : 'Energy counter'
    if (metricChannels[k]) return metricChannels[k]
    if (m.group === 'storage') {
        if (k.endsWith('.latency.read')) return 'Read latency'
        if (k.endsWith('.latency.write')) return 'Write latency'
        if (k.endsWith('.read')) return 'Read throughput'
        if (k.endsWith('.write')) return 'Write throughput'
        if (k.endsWith('.usage')) return 'Volume usage'
        if (/\.(used|capacity)$/.test(k)) return 'Volume size'
    }
    if (/^network\.[^.]+\.[^.]+$/.test(k)) return interfaceChannels[k.split('.')[2]!]
}
export function chartBuckets(
    points: MonitorSeries['series'][string],
    start: number,
    end: number,
    resolutionMs: number,
    width = 320,
) {
    const bins = new Map<number, { value: number; peak: number; t: number; breakBefore: boolean }>()
    let last = -Infinity,
        gaps = 0
    for (const point of points) {
        const t = Date.parse(point.at)
        if (!Number.isFinite(t) || t < start || t > end) continue
        const gap = t - last > resolutionMs * 1.5
        if (gap && Number.isFinite(last)) gaps++
        const x = Math.min(width - 1, Math.floor(((t - start) / (end - start)) * width))
        const previous = bins.get(x)
        bins.set(x, {
            value: point.value,
            peak: Math.max(point.max, previous?.peak ?? -Infinity),
            t,
            breakBefore: gap || !!previous?.breakBefore,
        })
        last = t
    }
    return { bins, gaps }
}

const workloadShareChannels: Record<string, string> = {
    'cpu.host': 'CPU share of host',
    'memory.host': 'Memory share of host',
    'cpu.allocated': 'CPU share of allocation',
    'memory.allocated': 'Memory share of allocation',
}

export function comparableSensor(source: MonitorMetric, candidate: MonitorMetric) {
    if (
        source.key === 'network.download' ||
        source.key === 'network.upload' ||
        candidate.key === 'network.download' ||
        candidate.key === 'network.upload'
    )
        return source.key === candidate.key && source.unit === candidate.unit
    if (source.group === 'memory' || sensorChannel(source) === 'Volume size') {
        if (source.key.split('.').at(-1) !== candidate.key.split('.').at(-1)) return false
    }
    return (
        source.unit === candidate.unit &&
        source.group === candidate.group &&
        sensorChannel(source) !== undefined &&
        sensorChannel(source) === sensorChannel(candidate)
    )
}

// Device and workload identifiers belong to one host. Let the user pair those channels explicitly.
export function automaticPeerChannel(source: MonitorMetric, candidates: MonitorMetric[]) {
    if (
        !['cpu.usage', 'network.download', 'network.upload', 'system.uptime'].includes(source.key) &&
        !source.key.startsWith('memory.') &&
        !/^cpu\.core\.\d+$/.test(source.key)
    )
        return undefined
    return candidates.find((peer) => peer.key === source.key && comparableSensor(source, peer))
}

export function workloadHistorySensors(
    item: { id: string; name: string },
    summary: boolean,
    share: 'allocated' | 'host',
    metrics: MonitorMetric[],
): MonitorMetric[] {
    return (['cpu', 'memory'] as const).map((group) => {
        const key = item.id + '.' + group + '.' + (summary ? 'used' : share)
        const reading = metrics.find((m) => m.key === key)
        if (reading) return reading
        return {
            key,
            group,
            unit: summary ? (group === 'cpu' ? 'cores' : 'B') : '%',
            label: item.name + ' · ' + (group === 'cpu' ? 'CPU' : 'Memory'),
            value: null,
        }
    })
}
