import { desktopPlatform } from './native/desktop'
import type { NodeInfo } from '@/components/monitor/data'

const refreshChannelName = 'nodestats:refresh'

export function notifyNodeRefreshChange(nodeId: string, refreshIntervalMs: number | null) {
    if (typeof BroadcastChannel === 'undefined') return
    try {
        const channel = new BroadcastChannel(refreshChannelName)
        channel.postMessage({ nodeId, refreshIntervalMs })
        channel.close()
    } catch {
        // BroadcastChannel may be unavailable in restricted contexts.
    }
}

export function subscribeNodeRefreshChange(
    nodeId: string,
    onChange: (refreshIntervalMs: number | null) => void,
): () => void {
    if (typeof BroadcastChannel === 'undefined') return () => {}
    try {
        const channel = new BroadcastChannel(refreshChannelName)
        channel.onmessage = (event: MessageEvent<{ nodeId?: unknown; refreshIntervalMs?: unknown }>) => {
            if (event.data?.nodeId !== nodeId) return
            const ms = event.data.refreshIntervalMs
            if (ms === null || (typeof ms === 'number' && Number.isInteger(ms) && ms >= 10 && ms <= 60_000)) {
                onChange(ms)
            }
        }
        return () => channel.close()
    } catch {
        return () => {}
    }
}

export type TaskManagerTab = 'processes' | 'startup' | 'history'

export interface OpenTaskManagerOptions {
    tab?: TaskManagerTab
    at?: string
}

export function buildTaskManagerUrl(
    node: Pick<NodeInfo, 'id' | 'name' | 'platform' | 'osVersion' | 'arch' | 'refreshIntervalMs'>,
    local: boolean,
    options?: OpenTaskManagerOptions,
) {
    const params = new URLSearchParams({
        node: node.id,
        name: node.name,
    })
    if (local) params.set('local', '1')
    if (node.platform) params.set('platform', node.platform)
    if (node.osVersion) params.set('osVersion', node.osVersion)
    if (node.arch) params.set('arch', node.arch)
    if (node.refreshIntervalMs != null) params.set('refreshMs', String(node.refreshIntervalMs))
    if (options?.tab) params.set('tab', options.tab)
    if (options?.at) params.set('at', options.at)
    return '/tasks?' + params.toString()
}

export function openTaskManagerWindow(
    node: Pick<NodeInfo, 'id' | 'name' | 'platform' | 'osVersion' | 'arch' | 'refreshIntervalMs'>,
    local: boolean,
    options?: OpenTaskManagerOptions,
) {
    const desktop = desktopPlatform()
    if (desktop?.openTaskManager) {
        void desktop.openTaskManager({
            id: node.id,
            name: node.name,
            local,
            platform: node.platform,
            osVersion: node.osVersion,
            arch: node.arch,
            refreshIntervalMs: node.refreshIntervalMs ?? null,
            ...(options?.tab ? { tab: options.tab } : {}),
            ...(options?.at ? { at: options.at } : {}),
        })
        return
    }
    if (typeof window === 'undefined') return
    const url = buildTaskManagerUrl(node, local, options)
    const target = 'nodestats-tasks-' + node.id
    const opened = window.open(url, target, 'popup=yes,width=1140,height=780,resizable=yes,scrollbars=yes')
    if (opened) {
        opened.focus()
        return
    }
    const fallback = window.open(url, '_blank')
    if (fallback) fallback.focus()
}
