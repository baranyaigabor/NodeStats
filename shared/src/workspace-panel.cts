const utilization = ['cpu', 'gpu', 'memory'] as const
const extraUnits = { network: 'B/s', power: 'W', temperature: '°C', storage: '%', system: 's' } as const
const labels = {
    cpu: 'CPU',
    gpu: 'GPU',
    memory: 'RAM',
    network: 'Net RX',
    power: 'Power',
    temperature: 'Temp',
    storage: 'Disk',
    system: 'Uptime',
}
export const hudDimensions = {
    Compact: { width: 320, height: 340 },
    Standard: { width: 356, height: 430 },
    Large: { width: 480, height: 550 },
}

type Utilization = (typeof utilization)[number]
type Extra = keyof typeof extraUnits
type Metric = keyof typeof labels
type NodeStatus = 'Live' | 'Offline' | 'Paired'
type Phase = 'loading' | 'error' | 'ready'
type AlertPreferences = { offline: boolean; overload: boolean; threshold: number }
type Readings = Partial<Record<Extra, { value: number; unit: string } | null>>
type Node = {
    id: string
    name: string
    status: NodeStatus
    favorite?: boolean
    refreshIntervalMs?: number | null
    sampleAt?: string | null
    values: Partial<Record<Utilization, number | null>>
    readings?: Readings
}
type Snapshot = {
    hudSize?: keyof typeof hudDimensions
    hudFontSize?: number
    signedIn: boolean
    account?: string | null
    phase?: Phase
    metrics?: readonly Metric[]
    nodes?: Node[]
    alerts?: AlertPreferences
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })

export function displayReading(group: Metric, node: Node) {
    const reading = Object.hasOwn(extraUnits, group)
        ? node.readings?.[group as Extra]
        : { value: node.values[group as Utilization], unit: '%' }
    if (reading?.value == null) return { text: '—', percent: null }
    const { value, unit } = reading
    if (unit === '%') {
        const percent = Math.round(Math.max(0, Math.min(100, value)))
        return { text: `${percent}%`, percent }
    }
    if (unit === 's') {
        const seconds = Math.max(0, value)
        const [divisor, suffix] =
            seconds >= 86400 ? [86400, 'd'] : seconds >= 3600 ? [3600, 'h'] : seconds >= 60 ? [60, 'm'] : [1, 's']
        return { text: `${numberFormat.format(seconds / divisor)}${suffix}`, percent: null }
    }
    if (unit === 'B/s') {
        const units = ['B/s', 'KiB/s', 'MiB/s', 'GiB/s', 'TiB/s']
        const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, Math.abs(value))) / 10))
        return { text: `${numberFormat.format(value / 1024 ** index)} ${units[index]}`, percent: null }
    }
    return { text: `${numberFormat.format(value)} ${unit}`, percent: null }
}
export function presentPanel(state: Snapshot) {
    const metrics = (state.metrics ?? []).map((id) => ({ id, label: labels[id] }))
    return {
        hudSize: state.hudSize ?? 'Standard',
        hudFontSize: state.hudFontSize ?? 13,
        signedIn: state.signedIn,
        phase: state.phase ?? 'ready',
        metrics,
        nodes: (state.nodes ?? []).slice(0, 100).map(({ id, name, status, favorite, values, readings }) => ({
            id,
            name,
            status,
            favorite,
            readings: Object.fromEntries(
                metrics.map(({ id: metric }) => [
                    metric,
                    displayReading(metric, { id, name, status, values, readings }),
                ]),
            ),
        })),
    }
}

const metricNames = { cpu: 'CPU', gpu: 'GPU', memory: 'RAM' }
const overloadDuration = 30_000
const maxSampleGap = 25_000

export function createAlertMonitor() {
    const nodes = new Map<
        string,
        {
            sawLive: boolean
            offlineSince: number | null
            metrics: Map<Utilization, { since: number; lastAt: number; firing: boolean }>
        }
    >()
    let account: Snapshot['account']
    let threshold: number | undefined

    return function evaluate(state: Snapshot, now = Date.now()) {
        if (account !== state.account || !state.alerts) {
            nodes.clear()
            account = state.account
        }
        if (!state.alerts) return []
        const { offline, overload, threshold: limit } = state.alerts
        if (threshold !== limit || !overload) {
            for (const node of nodes.values()) node.metrics.clear()
            threshold = limit
        }
        if (state.phase !== 'ready') {
            if (state.phase === 'error') {
                for (const node of nodes.values()) {
                    node.offlineSince = null
                    for (const [metric, episode] of node.metrics) {
                        if (!episode.firing) node.metrics.delete(metric)
                    }
                }
            }
            return []
        }

        const alerts = []
        const current = new Set()
        for (const node of state.nodes ?? []) {
            current.add(node.id)
            const live = node.status === 'Live'
            const was = nodes.get(node.id) || { sawLive: false, offlineSince: null, metrics: new Map() }
            nodes.set(node.id, was)
            if (!live) {
                was.metrics.clear()
                if (offline && was.sawLive && node.status === 'Offline') {
                    was.offlineSince ??= now
                    if (now - was.offlineSince >= 10_000) {
                        alerts.push({ id: node.id, title: 'Node offline', body: node.name + ' stopped reporting.' })
                        was.sawLive = false
                    }
                } else {
                    was.offlineSince = null
                    was.sawLive = false
                }
                continue
            }

            was.sawLive = true
            was.offlineSince = null
            if (!overload) continue
            const sampleAt = Date.parse(node.sampleAt || '')
            const triggered = []
            for (const metric of utilization) {
                const value = node.values[metric]
                const episode = was.metrics.get(metric)
                if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(sampleAt)) {
                    if (!episode?.firing) was.metrics.delete(metric)
                    continue
                }
                if (episode && sampleAt <= episode.lastAt) continue
                if (value < limit) {
                    if (!episode?.firing || value <= limit - 5) was.metrics.delete(metric)
                    continue
                }
                const sampleGap = Math.max(maxSampleGap, (node.refreshIntervalMs ?? 2_000) * 2 + 10_000)
                if (!episode || (!episode.firing && sampleAt - episode.lastAt > sampleGap)) {
                    was.metrics.set(metric, { since: sampleAt, lastAt: sampleAt, firing: false })
                    continue
                }
                episode.lastAt = sampleAt
                if (!episode.firing && sampleAt - episode.since >= overloadDuration) {
                    episode.firing = true
                    triggered.push(`${metricNames[metric]} ${Math.round(value)}%`)
                }
            }
            if (triggered.length) {
                alerts.push({
                    id: node.id,
                    title: 'Node overload',
                    body: `${node.name} · ${triggered.join(', ')} for at least 30 seconds.`,
                })
            }
        }
        for (const id of nodes.keys()) {
            if (!current.has(id)) nodes.delete(id)
        }
        return alerts
    }
}
