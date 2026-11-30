import {
    deduplicateMonitorNodes,
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    MONITOR_REFRESH_MAX_MS,
    sameMonitorHost,
    monitorWorkloads,
    type MonitorWorkload,
    type MonitorHostIdentity,
} from '@fullstack-starter/shared'
import { monitor, online, primary, type Reading, type Sample, type Tree } from '@/components/monitor/data'
import { localNodeId, utilizationMetrics, extraTrayMetrics, type TrayMetric, type TrayNode } from '@/lib/native/desktop'

export const PANEL_IDLE_REFRESH_MS = 10_000
export const PANEL_REMOTE_MIN_REFRESH_MS = 250

export function localPanelRefreshMs(overlayRunning: boolean, localRefreshIntervalMs?: number | null): number {
    const base = localRefreshIntervalMs ?? MONITOR_REFRESH_LOCAL_DEFAULT_MS
    return overlayRunning ? 10 : Math.max(100, base)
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
    const measured = metrics.flatMap((metric) => (metric.value == null ? [] : [{ ...metric, value: metric.value }]))
    const power = primary(
        'power',
        measured.filter((metric) => metric.unit === 'W'),
    )
    return {
        power: power?.value == null ? null : { value: power.value, unit: power.unit },
        temperature: measured.find((metric) => metric.group === 'temperature' && metric.unit === '°C'),
        storage: measured.find(
            (metric) => metric.group === 'storage' && metric.unit === '%' && metric.key.endsWith('.usage'),
        ),
        network: measured.find(
            (metric) => metric.group === 'network' && metric.unit === 'B/s' && metric.key.endsWith('.rx'),
        ),
        system: measured.find((metric) => metric.key === 'system.uptime' && metric.unit === 's'),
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

export async function readPanelNodes({
    pinnedNode,
    favoriteIds,
    groups,
    overload,
    signal,
    local,
}: {
    pinnedNode: string
    favoriteIds: Set<string>
    groups: readonly TrayMetric[]
    overload: boolean
    signal: AbortSignal
    local?: { pairedId: string | undefined; host?: MonitorHostIdentity; node: TrayNode }
}) {
    const needsReadings = groups.some((group) => extraTrayMetrics.some((metric) => metric === group))
    const { nodes } = await monitor<Tree>('/tree?summary=1', 'GET', undefined, signal)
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
    const pinnedRemoteId = remoteNodes.find((node) => node.id === pinnedNode)?.id
    const featured = pinnedRemoteId ?? (!localEntry ? remoteNodes[0]?.id : undefined)
    const priority = (id: string) => (id === featured ? 2 : Number(favoriteIds.has(id)))
    const ordered = [...remoteNodes].sort((a, b) => priority(b.id) - priority(a.id))
    // Older deployments can supply missing summary data through the live endpoint.
    const fallback = new Set(
        ordered
            .filter(
                (node) =>
                    online(node.lastSeen, node.refreshIntervalMs) &&
                    (!node.utilization || (needsReadings && !node.readings)),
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
            if ((groups.length || overload) && fallback.has(node.id)) {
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
                favorite: favoriteIds.has(node.id),
                refreshIntervalMs: refreshIntervalMs ?? null,
                sampleAt,
                values,
                workloads,
                readings,
            }
        }),
    )
    if (!localEntry) return remoteSnapshot
    if (pinnedRemoteId) {
        const [topRemote, ...rest] = remoteSnapshot
        return topRemote ? [topRemote, localEntry, ...rest] : [localEntry]
    }
    return [localEntry, ...remoteSnapshot]
}
