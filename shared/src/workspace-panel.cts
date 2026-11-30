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
export const alertDefaults = {
    offline: true,
    overload: true,
    threshold: 90,
    durationSeconds: 30,
    offlineSeconds: 10,
    disk: false,
    diskThreshold: 90,
    restarts: false,
    restartCount: 3,
    restartMinutes: 10,
    cooldownMinutes: 0,
    recovery: false,
    quietStart: '',
    quietEnd: '',
    maintenanceStart: '',
    maintenanceEnd: '',
}
export type AlertPreferences = typeof alertDefaults
export function normalizeAlertPreferences(raw?: Partial<AlertPreferences>): AlertPreferences {
    const number = (key: keyof AlertPreferences, min: number, max: number) => {
        const value = raw?.[key]
        return typeof value === 'number' && Number.isFinite(value)
            ? Math.max(min, Math.min(max, Math.round(value)))
            : Number(alertDefaults[key])
    }
    const time = (value?: string) => (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : '')
    const date = (value?: string) =>
        typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value)) ? value : ''
    return {
        offline: raw?.offline !== false,
        overload: raw?.overload !== false,
        threshold: number('threshold', 50, 100),
        durationSeconds: number('durationSeconds', 1, 3600),
        offlineSeconds: number('offlineSeconds', 1, 3600),
        disk: raw?.disk === true,
        diskThreshold: number('diskThreshold', 50, 100),
        restarts: raw?.restarts === true,
        restartCount: number('restartCount', 2, 20),
        restartMinutes: number('restartMinutes', 1, 60),
        cooldownMinutes: number('cooldownMinutes', 0, 1440),
        recovery: raw?.recovery === true,
        quietStart: time(raw?.quietStart),
        quietEnd: time(raw?.quietEnd),
        maintenanceStart: date(raw?.maintenanceStart),
        maintenanceEnd: date(raw?.maintenanceEnd),
    }
}
export function alertMuted(rules: AlertPreferences, at: number) {
    if (Date.parse(rules.maintenanceStart) <= at && at < Date.parse(rules.maintenanceEnd)) return true
    const { quietStart, quietEnd } = rules
    if (!quietStart || !quietEnd || quietStart === quietEnd) return false
    const date = new Date(at)
    const clock = [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':')
    return quietStart < quietEnd ? clock >= quietStart && clock < quietEnd : clock >= quietStart || clock < quietEnd
}
export type AlertTransition = {
    id: string
    name: string
    rule: string
    title: string
    body: string
    at: number
    status: 'firing' | 'resolved'
}
type Readings = Partial<Record<Extra, { value: number; unit: string } | null>>
export type AlertNode = {
    workloads?: { id: string; name: string; running: boolean }[]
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
    nodes?: AlertNode[]
    alerts?: Partial<AlertPreferences>
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })

export function displayReading(group: Metric, node: AlertNode) {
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

const workloadLimit = 256
const metricNames = { cpu: 'CPU', gpu: 'GPU', memory: 'RAM' }
type ObservationState = {
    live: boolean
    lastObservation: number
    sampleAt: number
    pending: Map<string, number>
    workloads: Map<string, { running: boolean; sawRunning: boolean; cycles: number[]; since: number }>
}

export function createAlertMonitor(activeRules?: (host: string) => Set<string>) {
    const nodes = new Map<string, ObservationState>()
    const active = new Map<string, Set<string>>()
    let scope: string | null | undefined
    let previousRules = ''

    return function evaluate(state: Snapshot, now = Date.now()): AlertTransition[] {
        if (scope !== state.account || !state.alerts) {
            nodes.clear()
            active.clear()
            scope = state.account
        }
        if (!state.alerts) return []
        const rules = normalizeAlertPreferences(state.alerts)
        const signature = JSON.stringify([
            rules.threshold,
            rules.diskThreshold,
            rules.durationSeconds,
            rules.offlineSeconds,
            rules.restartCount,
            rules.restartMinutes,
            rules.restarts,
            rules.disk,
            rules.offline,
            rules.overload,
        ])
        if (previousRules !== signature) nodes.clear()
        if (state.phase === 'error') {
            for (const host of nodes.values()) {
                host.pending.clear()
                host.workloads.clear()
            }
        }
        previousRules = signature
        if (state.phase !== 'ready') return []
        const alerts: AlertTransition[] = []
        const current = new Set<string>()
        for (const node of (state.nodes ?? []).slice(0, 256)) {
            current.add(node.id)
            let persisted: Set<string> | undefined
            let firing = active.get(node.id)
            if (!firing) {
                persisted = activeRules?.(node.id)
                // Load individual restart incidents when the corresponding workload is observed.
                firing = new Set(
                    [...(persisted ?? [])].filter((rule) => !rule.startsWith('restart:') || !rules.restarts),
                )
            }
            active.set(node.id, firing)
            const was: ObservationState = nodes.get(node.id) ?? {
                live: false,
                lastObservation: now,
                sampleAt: -Infinity,
                pending: new Map(),
                workloads: new Map(),
            }
            nodes.set(node.id, was)
            const gap = node.refreshIntervalMs ? Math.max(3_000, node.refreshIntervalMs * 3) : 25_000
            const transition = (rule: string, on: boolean, title: string, detail: string, at: number) => {
                if (firing.has(rule) === on) return
                if (on) firing.add(rule)
                else firing.delete(rule)
                alerts.push({
                    id: node.id,
                    name: node.name,
                    rule,
                    title,
                    body: node.name + ' · ' + detail,
                    at,
                    status: on ? 'firing' : 'resolved',
                })
            }
            for (const rule of [...firing]) {
                const enabled =
                    rule === 'offline'
                        ? rules.offline
                        : rule === 'disk'
                          ? rules.disk
                          : rule.startsWith('restart:')
                            ? rules.restarts
                            : rules.overload
                if (!enabled)
                    transition(rule, false, 'Alert rule disabled', 'Monitoring for this rule was disabled.', now)
            }
            if (now - was.lastObservation > gap) {
                was.pending.clear()
                was.workloads.clear()
            }
            was.lastObservation = now
            if (node.status !== 'Live') {
                const since = was.pending.get('offline') ?? now
                was.pending.clear()
                was.workloads.clear()
                if (node.status === 'Offline' && was.live && rules.offline) {
                    was.pending.set('offline', since)
                    if (now - since >= rules.offlineSeconds * 1000)
                        transition('offline', true, 'Node offline', 'Stopped reporting.', now)
                } else was.live = false
                continue
            }
            was.live = true
            was.pending.delete('offline')
            if (rules.offline) transition('offline', false, 'Node online', 'Reporting resumed.', now)
            const at = Date.parse(node.sampleAt ?? '')
            if (!Number.isFinite(at) || now - at > gap || at > now + 5000) {
                was.pending.clear()
                was.workloads.clear()
                continue
            }
            if (at <= was.sampleAt) continue
            if (at - was.sampleAt > gap) {
                was.pending.clear()
                was.workloads.clear()
            }
            was.sampleAt = at
            const percentage = (rule: string, value: number | null | undefined, threshold: number, label: string) => {
                if (value == null || !Number.isFinite(value) || value < 0 || value > 100) {
                    was.pending.delete(rule)
                    return
                }
                if (value < threshold) {
                    was.pending.delete(rule)
                    if (value <= threshold - 5)
                        transition(rule, false, label + ' recovered', label + ' at ' + Math.round(value) + '%.', at)
                    return
                }
                const since = was.pending.get(rule) ?? at
                was.pending.set(rule, since)
                if (at - since >= rules.durationSeconds * 1000) {
                    transition(
                        rule,
                        true,
                        rule === 'disk' ? 'Disk space low' : 'Node overload',
                        label + ' ' + Math.round(value) + '% for at least ' + rules.durationSeconds + ' seconds.',
                        at,
                    )
                }
            }
            if (rules.overload)
                for (const metric of utilization)
                    percentage(metric, node.values[metric], rules.threshold, metricNames[metric])
            if (rules.disk)
                percentage(
                    'disk',
                    node.readings?.storage?.unit === '%' ? node.readings.storage.value : null,
                    rules.diskThreshold,
                    'Disk used',
                )
            if (!rules.restarts || !node.workloads) {
                was.workloads.clear()
                continue
            }
            const windowMs = rules.restartMinutes * 60_000
            const observed = new Set<string>()
            for (const workload of node.workloads.slice(0, workloadLimit)) {
                observed.add(workload.id)
                const previous = was.workloads.get(workload.id)
                const sample = previous ?? { running: workload.running, sawRunning: false, cycles: [], since: at }
                sample.cycles = sample.cycles.filter((time) => time > at - windowMs)
                if (previous && sample.sawRunning && !sample.running && workload.running) sample.cycles.push(at)
                sample.cycles = sample.cycles.slice(-rules.restartCount)
                sample.sawRunning ||= workload.running
                sample.running = workload.running
                was.workloads.set(workload.id, sample)
                const rule = 'restart:' + workload.id
                if (!previous && !firing.has(rule) && activeRules) {
                    persisted ??= activeRules(node.id)
                    if (persisted.has(rule)) firing.add(rule)
                }
                if (sample.cycles.length >= rules.restartCount)
                    transition(
                        rule,
                        true,
                        'Repeated workload stop/start cycles',
                        workload.name +
                            ' observed running again after stopping ' +
                            rules.restartCount +
                            ' times in ' +
                            rules.restartMinutes +
                            ' min.',
                        at,
                    )
                else if (at - sample.since >= windowMs)
                    transition(
                        rule,
                        false,
                        'Workload stop/start rate recovered',
                        workload.name + ' is below the stop/start limit.',
                        at,
                    )
            }
            for (const id of was.workloads.keys()) if (!observed.has(id)) was.workloads.delete(id)
            // Bound volatile incidents when short-lived workload IDs churn. Eviction is not recovery.
            if (firing.size > workloadLimit) {
                const restarts = [...firing].filter((rule) => rule.startsWith('restart:'))
                let excess = restarts.length - workloadLimit
                for (const rule of restarts) {
                    if (excess <= 0) break
                    if (!observed.has(rule.slice('restart:'.length))) {
                        firing.delete(rule)
                        excess--
                    }
                }
            }
        }
        for (const id of active.keys())
            if (!current.has(id)) {
                nodes.delete(id)
                active.delete(id)
            }
        return alerts
    }
}
