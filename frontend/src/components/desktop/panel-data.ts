import {
    deduplicateMonitorNodes,
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    MONITOR_REFRESH_MAX_MS,
    sameMonitorHost,
    supportsTaskManager,
    monitorWorkloads,
    type MonitorWorkload,
    type MonitorHostIdentity,
} from '@fullstack-starter/shared'
import {
    monitor,
    networkReadings,
    online,
    primary,
    type Reading,
    type Sample,
    type Tree,
} from '@/components/monitor/data'
import {
    localNodeId,
    utilizationMetrics,
    extraTrayMetrics,
    type OverlayPosition,
    type TrayMetric,
    type TrayNode,
} from '@/lib/native/desktop'

import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'

export const PANEL_IDLE_REFRESH_MS = 10_000
export const PANEL_REMOTE_MIN_REFRESH_MS = 5000
export const PANEL_OPEN_REFRESH_MIN_GAP_MS = 2000

/**
 * Decides whether the stored Performance Monitor settings still have to be sent to the desktop shell, which only
 * happens until the shell has stored a preference of its own.
 *
 * @param pending True while the session is still loading.
 * @param configured The shell's report of whether it holds a stored preference.
 * @returns True when the local settings should be pushed once.
 */
export function shouldPushOverlay(pending: boolean, configured: boolean | undefined): boolean {
    return !pending && configured === false
}

/**
 * Decides whether a position stored by the desktop shell, for example after a tray menu choice, has to be copied into
 * the local preferences. Each reported position is considered once, so a stale report cannot undo a newer local edit.
 *
 * @param input Session state and the positions involved.
 * @param input.pending True while the session is still loading.
 * @param input.configured The shell's report of whether it holds a stored preference.
 * @param input.stored The position the shell currently reports.
 * @param input.seen The last reported position that was already considered.
 * @param input.preferred The position in the local preferences.
 * @returns Nothing to do, or the position to remember and whether it must be saved locally.
 */
export function reconcileOverlayPosition({
    pending,
    configured,
    stored,
    seen,
    preferred,
}: {
    pending: boolean
    configured: boolean | undefined
    stored: OverlayPosition | undefined
    seen: OverlayPosition | undefined
    preferred: OverlayPosition
}): { seen: OverlayPosition; save: boolean } | undefined {
    if (pending || configured !== true || !stored || stored === seen) return undefined
    return { seen: stored, save: stored !== preferred }
}

/**
 * Decides whether opening the quick panel should fetch a fresh snapshot instead of showing the cached one.
 *
 * @param lastPublishedAt Epoch milliseconds of the last snapshot sent to the tray.
 * @param now Current epoch milliseconds.
 * @returns True when the cached snapshot is older than the minimum gap or the clock moved backwards.
 */
export function shouldRefreshOnPanelOpen(lastPublishedAt: number, now: number): boolean {
    const age = now - lastPublishedAt
    return !(age >= 0 && age < PANEL_OPEN_REFRESH_MIN_GAP_MS)
}

export function localPanelRefreshMs(localRefreshIntervalMs?: number | null): number {
    const base = localRefreshIntervalMs ?? MONITOR_REFRESH_LOCAL_DEFAULT_MS
    return Math.max(1000, base)
}

export function remotePanelRefreshMs(nodes?: ReadonlyArray<{ refreshIntervalMs?: number | null }> | null): number {
    if (!nodes?.length) return PANEL_IDLE_REFRESH_MS
    let fastest = MONITOR_REFRESH_MAX_MS
    for (const node of nodes) {
        const ms = node.refreshIntervalMs ?? MONITOR_REFRESH_DEFAULT_MS
        if (ms < fastest) fastest = ms
    }
    return Math.max(PANEL_REMOTE_MIN_REFRESH_MS, Math.min(MONITOR_REFRESH_MAX_MS, fastest))
}

export function utilization(metrics: Reading[]): TrayNode['values'] {
    const values: TrayNode['values'] = { cpu: null, gpu: null, memory: null }
    for (const group of utilizationMetrics) {
        const metric = primary(group, metrics)
        values[group] = metric?.unit === '%' ? metric.value : null
    }
    return values
}

export function extraReadings(metrics: Reading[]): TrayNode['readings'] {
    const power = primary(
        'power',
        metrics.filter((metric) => metric.group === 'power' && metric.unit === 'W' && metric.value != null),
    )
    const reading = (matches: (metric: Reading) => boolean) => {
        const metric = metrics.find((candidate) => candidate.value != null && matches(candidate))
        return metric?.value == null ? undefined : { value: metric.value, unit: metric.unit }
    }
    const [download, upload] = networkReadings(metrics, false)
    const rate = (metric: Reading | undefined) =>
        metric?.unit === 'B/s' && metric.value != null ? { value: metric.value, unit: metric.unit } : undefined
    return {
        download: rate(download.reading),
        upload: rate(upload.reading),
        power: power?.value == null ? null : { value: power.value, unit: power.unit },
        temperature: reading((metric) => metric.group === 'temperature' && metric.unit === '°C'),
        storage: reading(
            (metric) => metric.group === 'storage' && metric.unit === '%' && metric.key.endsWith('.usage'),
        ),
        network: reading((metric) => metric.group === 'network' && metric.unit === 'B/s' && metric.key.endsWith('.rx')),
        system: reading((metric) => metric.key === 'system.uptime' && metric.unit === 's'),
    }
}

export function observableWorkloads(workloads?: MonitorWorkload[], fromSummary = false) {
    // Older summaries fold unknown state into false. Only use explicitly observed summary state.
    return workloads
        ?.filter(
            (w) =>
                (fromSummary ? w.stateKnown === true : w.stateKnown !== false) &&
                !w.deployment &&
                (!w.level || w.level === 'Kubernetes container'),
        )
        .slice(0, 256)
}

/**
 * Maps pins that point at the paired copy of this machine to the local entry, so a pin keeps working however the
 * machine is identified, and removes duplicates the mapping creates.
 *
 * @param pins Pinned node ids in pin order.
 * @param localAliases Ids that identify this machine besides the local node id.
 * @returns The pins with local aliases replaced by the local node id.
 */
export function resolvePins(pins: readonly string[], localAliases: ReadonlySet<string>): string[] {
    return [...new Set(pins.map((id) => (localAliases.has(id) ? localNodeId : id)))]
}

/**
 * Reads the summary tree through the API. It is the source of the panel whenever the live feed is not available.
 *
 * @param signal Cancels the request.
 * @returns The nodes of the account with their summary readings.
 */
export const pollSummaryTree = (signal: AbortSignal) => monitor<Tree>('/tree?summary=1', 'GET', undefined, signal)

export async function readPanelNodes({
    pins,
    favoriteIds,
    groups,
    alerts,
    signal,
    local,
    readTree = pollSummaryTree,
}: {
    pins: readonly string[]
    favoriteIds: Set<string>
    groups: readonly TrayMetric[]
    alerts: AlertPreferences
    signal: AbortSignal
    local?: { pairedId: string | undefined; host?: MonitorHostIdentity; node: TrayNode }
    readTree?: (signal: AbortSignal) => Promise<Pick<Tree, 'nodes'>>
}) {
    const needsUtilization = alerts.cpu || alerts.gpu || alerts.memory
    const needsNetworkRate = (node: Tree['nodes'][number], direction: 'upload' | 'download') =>
        alerts[direction] &&
        (node.readings?.[direction] === undefined || (node.readings[direction] === null && !!node.readings.network))
    const needsReadings = groups.some((group) => extraTrayMetrics.some((metric) => metric === group))
    const { nodes } = await readTree(signal)
    const deduped = deduplicateMonitorNodes(nodes, local?.pairedId)
    const matchedLocal = local
        ? nodes.filter((node) => node.id === local.pairedId || (local.host ? sameMonitorHost(node, local.host) : false))
        : []
    const matchedLocalIds = new Set(matchedLocal.map(({ id }) => id))
    const remoteNodes = deduped.filter((node) => !matchedLocalIds.has(node.id))
    const localFavorite = Boolean(
        local &&
        (local.node.favorite || favoriteIds.has(localNodeId) || matchedLocal.some(({ id }) => favoriteIds.has(id))),
    )
    const localEntry: TrayNode | undefined = local && { ...local.node, favorite: localFavorite }
    const orderedPins = resolvePins(pins, matchedLocalIds)
    const featured = !localEntry && orderedPins.length === 0 ? remoteNodes[0]?.id : undefined
    const priority = (id: string) => (id === featured ? 2 : Number(favoriteIds.has(id)))
    const ordered = [...remoteNodes].sort((a, b) => priority(b.id) - priority(a.id))
    // Older deployments can supply missing summary data through the live endpoint.
    const fallback = new Set(
        ordered
            .filter(
                (node) =>
                    online(node.lastSeen, node.refreshIntervalMs) &&
                    (((needsUtilization || groups.length > 0) && !node.utilization) ||
                        ((needsReadings || alerts.disk) && !node.readings) ||
                        needsNetworkRate(node, 'upload') ||
                        needsNetworkRate(node, 'download')),
            )
            .slice(0, 6)
            .map((node) => node.id),
    )
    const remoteSnapshot: TrayNode[] = await Promise.all(
        ordered.map(async (node) => {
            const values: TrayNode['values'] = { cpu: null, gpu: null, memory: null }
            let workloads = observableWorkloads(node.workloads, true)
            let readings: TrayNode['readings']
            let sampleAt = node.sampleAt || null
            const { lastSeen, refreshIntervalMs } = node
            if (online(sampleAt, refreshIntervalMs) && online(lastSeen, refreshIntervalMs)) {
                Object.assign(values, node.utilization)
                readings = node.readings
            }
            if (fallback.has(node.id)) {
                const sample = await monitor<Sample>(
                    '/nodes/' + encodeURIComponent(node.id) + '/live',
                    'GET',
                    undefined,
                    signal,
                ).catch(() => null)
                if (sample && online(sample.at, refreshIntervalMs)) {
                    sampleAt = sample.at
                    Object.assign(values, utilization(sample.metrics))
                    readings = extraReadings(sample.metrics)
                    workloads = observableWorkloads(monitorWorkloads(sample.metrics))
                }
            }
            return {
                id: node.id,
                name: node.name,
                status: online(lastSeen, refreshIntervalMs) ? 'Live' : lastSeen ? 'Offline' : 'Paired',
                lastSeen: lastSeen ?? null,
                taskManager: supportsTaskManager(node),
                favorite: favoriteIds.has(node.id),
                refreshIntervalMs: refreshIntervalMs ?? null,
                sampleAt,
                values,
                workloads,
                readings,
            }
        }),
    )
    const rank = (id: string) => {
        const index = orderedPins.indexOf(id)
        return index === -1 ? orderedPins.length : index
    }
    return [...(localEntry ? [localEntry] : []), ...remoteSnapshot].sort((a, b) => rank(a.id) - rank(b.id))
}
