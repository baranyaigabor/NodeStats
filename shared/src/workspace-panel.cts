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

const MILLISECONDS_PER_MINUTE = 60_000
export const LOCAL_ALERT_MUTE_LIMIT = 64
export const LOCAL_ALERT_QUICK_SNOOZE_MS = 60 * MILLISECONDS_PER_MINUTE
export const LOCAL_ALERT_MAX_SNOOZE_MS = 30 * 24 * 60 * MILLISECONDS_PER_MINUTE
const localMuteNodeId = /^[a-z0-9_-]{1,128}$/i
const localMuteRule = /^[a-z0-9:_.-]{1,160}$/i

/** Target of a local snooze: every alert, one node or one rule family. */
export type LocalAlertMuteScope =
    { kind: 'account' } | { kind: 'node'; nodeId: string } | { kind: 'rule'; rule: string }

/** Snooze kept in the local alert preferences. `mutedUntil` is an ISO 8601 UTC timestamp. */
export type LocalAlertMute = { scope: LocalAlertMuteScope; mutedUntil: string }

export const alertDefaults = {
    offline: true,
    cpu: true,
    gpu: true,
    memory: true,
    upload: false,
    download: false,
    uploadThreshold: 100,
    downloadThreshold: 100,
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
    mutes: [] as LocalAlertMute[],
}
export type AlertPreferences = typeof alertDefaults
type SavedAlertPreferences = Partial<AlertPreferences> & { overload?: boolean }
export function normalizeAlertPreferences(raw?: SavedAlertPreferences): AlertPreferences {
    const number = (key: keyof AlertPreferences, min: number, max: number) => {
        const value = raw?.[key]
        return typeof value === 'number' && Number.isFinite(value)
            ? Math.max(min, Math.min(max, Math.round(value)))
            : Number(alertDefaults[key])
    }
    const time = (value?: string) => (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : '')
    const date = (value?: string) =>
        typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value)) ? value : ''
    const overload = raw?.overload !== false
    return {
        offline: raw?.offline !== false,
        cpu: typeof raw?.cpu === 'boolean' ? raw.cpu : overload,
        gpu: typeof raw?.gpu === 'boolean' ? raw.gpu : overload,
        memory: typeof raw?.memory === 'boolean' ? raw.memory : overload,
        upload: raw?.upload === true,
        download: raw?.download === true,
        uploadThreshold: number('uploadThreshold', 1, 100000),
        downloadThreshold: number('downloadThreshold', 1, 100000),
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
        mutes: normalizeLocalMutes(raw?.mutes),
    }
}

function normalizeLocalScope(raw: unknown): LocalAlertMuteScope | undefined {
    const scope = raw as { kind?: unknown; nodeId?: unknown; rule?: unknown } | null | undefined
    if (scope?.kind === 'account') return { kind: 'account' }
    if (scope?.kind === 'node' && typeof scope.nodeId === 'string' && localMuteNodeId.test(scope.nodeId))
        return { kind: 'node', nodeId: scope.nodeId }
    if (scope?.kind === 'rule' && typeof scope.rule === 'string' && localMuteRule.test(scope.rule))
        return { kind: 'rule', rule: scope.rule }
    return undefined
}

/**
 * Builds the key that identifies the target of a local snooze so that one scope owns one entry.
 * @param scope Snooze scope.
 */
export function localAlertMuteKey(scope: LocalAlertMuteScope): string {
    switch (scope.kind) {
        case 'account':
            return 'account'
        case 'node':
            return 'node:' + scope.nodeId.toLowerCase()
        case 'rule':
            return 'rule:' + scope.rule
        default: {
            const unreachable: never = scope
            return unreachable
        }
    }
}

function normalizeLocalMutes(raw: unknown): LocalAlertMute[] {
    if (!Array.isArray(raw)) return []
    const byScope = new Map<string, LocalAlertMute>()
    for (const entry of raw.slice(0, LOCAL_ALERT_MUTE_LIMIT)) {
        const scope = normalizeLocalScope(entry?.scope)
        const until = typeof entry?.mutedUntil === 'string' ? Date.parse(entry.mutedUntil) : NaN
        if (scope && Number.isFinite(until))
            byScope.set(localAlertMuteKey(scope), { scope, mutedUntil: new Date(until).toISOString() })
    }
    return [...byScope.values()]
}

function localMuteApplies(mute: LocalAlertMute, target: { id: string; rule: string }, at: number): boolean {
    if (Date.parse(mute.mutedUntil) <= at) return false
    switch (mute.scope.kind) {
        case 'account':
            return true
        case 'node':
            return mute.scope.nodeId.toLowerCase() === target.id.toLowerCase()
        case 'rule':
            return mute.scope.rule === (target.rule.startsWith('restart:') ? 'restarts' : target.rule)
        default: {
            const unreachable: never = mute.scope
            return unreachable
        }
    }
}

/**
 * Lists the local snoozes that are still in force.
 * @param rules Alert preferences.
 * @param now Epoch milliseconds.
 */
export function activeLocalMutes(rules: AlertPreferences, now: number): LocalAlertMute[] {
    return rules.mutes.filter((mute) => Date.parse(mute.mutedUntil) > now)
}

/**
 * Sets the exact end of a local snooze. Expired entries are dropped, the end is capped at 30 days and a past end
 * clears the snooze. At most 64 entries are kept, the ones that end last.
 * @param rules Alert preferences.
 * @param scope Target of the snooze.
 * @param mutedUntil Epoch milliseconds the snooze ends.
 * @param now Epoch milliseconds.
 */
export function snoozeLocalAlerts(
    rules: AlertPreferences,
    scope: LocalAlertMuteScope,
    mutedUntil: number,
    now: number,
): AlertPreferences {
    const key = localAlertMuteKey(scope)
    const kept = activeLocalMutes(rules, now).filter((mute) => localAlertMuteKey(mute.scope) !== key)
    if (mutedUntil <= now) return { ...rules, mutes: kept }
    const end = Math.min(mutedUntil, now + LOCAL_ALERT_MAX_SNOOZE_MS)
    const mutes = [...kept, { scope, mutedUntil: new Date(end).toISOString() }]
        .sort((a, b) => Date.parse(b.mutedUntil) - Date.parse(a.mutedUntil))
        .slice(0, LOCAL_ALERT_MUTE_LIMIT)
    return { ...rules, mutes }
}

/**
 * Snoozes for one hour from now without ever shortening a snooze that already lasts longer.
 * @param rules Alert preferences.
 * @param scope Target of the snooze.
 * @param now Epoch milliseconds.
 */
export function quickSnoozeLocalAlerts(
    rules: AlertPreferences,
    scope: LocalAlertMuteScope,
    now: number,
): AlertPreferences {
    const key = localAlertMuteKey(scope)
    const current = activeLocalMutes(rules, now).find((mute) => localAlertMuteKey(mute.scope) === key)
    const until = Math.max(now + LOCAL_ALERT_QUICK_SNOOZE_MS, current ? Date.parse(current.mutedUntil) : 0)
    return snoozeLocalAlerts(rules, scope, until, now)
}

/**
 * Removes the local snooze of a scope.
 * @param rules Alert preferences.
 * @param scope Target of the snooze.
 */
export function clearLocalAlertMute(rules: AlertPreferences, scope: LocalAlertMuteScope): AlertPreferences {
    const key = localAlertMuteKey(scope)
    return { ...rules, mutes: rules.mutes.filter((mute) => localAlertMuteKey(mute.scope) !== key) }
}

/**
 * Tells whether alerts are muted by maintenance, quiet hours or, when a target is given, a snooze.
 * @param rules Alert preferences.
 * @param at Epoch milliseconds of the alert.
 * @param target Node id and rule key of the alert to test against the snoozes.
 */
export function alertMuted(rules: AlertPreferences, at: number, target?: { id: string; rule: string }) {
    if (target && rules.mutes.some((mute) => localMuteApplies(mute, target, at))) return true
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
type Readings = Partial<Record<Extra | 'upload' | 'download', { value: number; unit: string } | null>>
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
    alerts?: SavedAlertPreferences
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
            rules.cpu,
            rules.gpu,
            rules.memory,
            rules.upload,
            rules.download,
            rules.uploadThreshold,
            rules.downloadThreshold,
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
                const enabled = rule.startsWith('restart:')
                    ? rules.restarts
                    : rules[rule as keyof AlertPreferences] === true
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
            const measure = (
                rule: string,
                value: number | null | undefined,
                threshold: number,
                label: string,
                rate = false,
            ) => {
                if (value == null || !Number.isFinite(value) || value < 0 || (!rate && value > 100)) {
                    was.pending.delete(rule)
                    return
                }
                const reading = rate ? numberFormat.format(value) + ' MiB/s' : Math.round(value) + '%'
                if (value < threshold) {
                    was.pending.delete(rule)
                    if (value <= (rate ? threshold * 0.95 : threshold - 5))
                        transition(rule, false, label + ' recovered', label + ' at ' + reading + '.', at)
                    return
                }
                const since = was.pending.get(rule) ?? at
                was.pending.set(rule, since)
                if (at - since >= rules.durationSeconds * 1000) {
                    transition(
                        rule,
                        true,
                        rate ? label + ' rate high' : rule === 'disk' ? 'Disk space low' : 'Node overload',
                        label + ' ' + reading + ' for at least ' + rules.durationSeconds + ' seconds.',
                        at,
                    )
                }
            }
            for (const metric of utilization)
                if (rules[metric]) measure(metric, node.values[metric], rules.threshold, metricNames[metric])
            for (const direction of ['upload', 'download'] as const) {
                if (!rules[direction]) continue
                const reading = node.readings?.[direction]
                measure(
                    direction,
                    reading?.unit === 'B/s' ? reading.value / 1024 ** 2 : null,
                    rules[`${direction}Threshold`],
                    direction === 'upload' ? 'Upload' : 'Download',
                    true,
                )
            }
            if (rules.disk)
                measure(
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
