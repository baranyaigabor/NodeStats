'use client'

import { Suspense, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { MONITOR_REFRESH_LOCAL_DEFAULT_MS, supportsTaskManager } from '@fullstack-starter/shared'
import NodeTasks from '@/components/monitor/NodeTasks'
import { monitor, type NodeInfo, type Tree } from '@/components/monitor/data'
import {
    desktopPlatform,
    localNodeId,
    normalizeLocalRefreshIntervalMs,
    useCollectorStatus,
    useDesktopPreferences,
    useOverlayStatus,
    type LocalSnapshot,
} from '@/lib/native/desktop'
import { isDesktop } from '@/lib/native/platform'
import { useSession } from '@/lib/use-session'

function TaskManagerWindowContent() {
    const search = useSearchParams()
    const { data: session, isPending } = useSession()
    const user = session?.user.id
    const nodeParam = search.get('node')?.trim() || ''
    const isLocalParam = search.get('local') === '1' || nodeParam === localNodeId
    const local = isDesktop && isLocalParam
    const initialName = search.get('name')?.trim() || (local ? 'This machine' : 'Node')
    const initialPlatform = search.get('platform')?.trim() || (local ? desktopPlatform()?.platform || 'linux' : 'linux')
    const initialOsVersion = search.get('osVersion')?.trim() || undefined
    const initialArch = search.get('arch')?.trim() || undefined
    const initialRefreshMs = normalizeLocalRefreshIntervalMs(Number(search.get('refreshMs')))
    const rawTab = search.get('tab')?.trim()
    const initialTab: 'processes' | 'startup' | 'history' =
        rawTab === 'history' || rawTab === 'startup' ? rawTab : 'processes'
    const initialHistoryAt = search.get('at')?.trim() || undefined

    const [remoteLookup, setRemoteLookup] = useState<{
        id: string
        user: string
        node: NodeInfo | null
    } | null>(null)
    const [localSnap, setLocalSnap] = useState<LocalSnapshot>()
    const [localOverrideMs, setLocalOverrideMs] = useState<number | null | undefined>(undefined)
    const preferences = useDesktopPreferences(user)
    const overlayRunning = useOverlayStatus()?.running === true
    useCollectorStatus(user)

    useEffect(() => {
        if (!local) return
        const desktop = desktopPlatform()
        if (!desktop) return
        let active = true
        void desktop
            .localSnapshot()
            .then((snap) => {
                if (active) setLocalSnap(snap)
            })
            .catch(() => undefined)
        const unsubRefresh = desktop.onLocalRefreshInterval?.((next) => {
            setLocalOverrideMs(normalizeLocalRefreshIntervalMs(next))
        })
        return () => {
            active = false
            unsubRefresh?.()
        }
    }, [local])

    useEffect(() => {
        if (local || !nodeParam || !user) return
        let active = true
        void monitor<Tree>('/tree')
            .then((tree) => {
                if (!active) return
                const node = tree.nodes.find((item) => item.id === nodeParam) ?? null
                setRemoteLookup({ id: nodeParam, user, node })
            })
            .catch(() => {
                if (active) setRemoteLookup({ id: nodeParam, user, node: null })
            })
        return () => {
            active = false
        }
    }, [local, nodeParam, user])

    const activeLocalBaseMs =
        localOverrideMs !== undefined ? localOverrideMs : (preferences.localRefreshIntervalMs ?? initialRefreshMs)
    const localBaseInterval = activeLocalBaseMs ?? MONITOR_REFRESH_LOCAL_DEFAULT_MS
    const effectiveLocalRefreshMs = overlayRunning ? Math.min(localBaseInterval, 10) : localBaseInterval

    const node: NodeInfo | null = local
        ? {
              id: localNodeId,
              name: localSnap?.node.name || initialName,
              platform: localSnap?.node.platform || initialPlatform,
              hostname: localSnap?.node.hostname,
              arch: localSnap?.node.arch || initialArch,
              osVersion: localSnap?.node.osVersion || initialOsVersion,
              workload: null,
              folderId: null,
              position: 0,
              refreshIntervalMs: effectiveLocalRefreshMs,
              lastSeen: localSnap?.sample.at ?? null,
          }
        : remoteLookup && remoteLookup.id === nodeParam && remoteLookup.user === user
          ? remoteLookup.node
          : null

    useEffect(() => {
        document.title = node ? `${node.name} — Task Manager | NodeStats` : 'Task Manager | NodeStats'
    }, [node])

    if (!local && !nodeParam) {
        return (
            <main className='min-h-dvh p-6 text-foreground'>
                <div className='mx-auto max-w-xl rounded-xl border border-[#2d2f36] bg-[#17181c] p-6 text-center'>
                    <h1 className='text-base font-semibold'>No target node specified</h1>
                    <p className='mt-2 text-sm text-muted-foreground'>
                        Launch Task Manager from a node overview or context menu in NodeStats.
                    </p>
                </div>
            </main>
        )
    }

    if (!local && !isPending && !user) {
        return (
            <main className='min-h-dvh p-6 text-foreground'>
                <div className='mx-auto max-w-xl rounded-xl border border-[#2d2f36] bg-[#17181c] p-6 text-center'>
                    <h1 className='text-base font-semibold'>Sign in required</h1>
                    <p className='mt-2 text-sm text-muted-foreground'>
                        Sign in to NodeStats to inspect remote node processes.
                    </p>
                </div>
            </main>
        )
    }

    if (!local && (isPending || remoteLookup?.id !== nodeParam || remoteLookup.user !== user)) {
        return (
            <main className='min-h-dvh p-6 text-sm text-muted-foreground' role='status'>
                Opening Task Manager…
            </main>
        )
    }

    if (!node || !supportsTaskManager(node, local)) {
        return (
            <main className='min-h-dvh p-6 text-foreground'>
                <div className='mx-auto max-w-xl rounded-xl border border-[#2d2f36] bg-[#17181c] p-6 text-center'>
                    <h1 className='text-base font-semibold'>Task Manager is unavailable for this node</h1>
                    <p className='mt-2 text-sm text-muted-foreground'>
                        Task Manager requires the NodeStats desktop app on the target node.
                    </p>
                </div>
            </main>
        )
    }

    return (
        <main className='min-h-dvh p-3 sm:p-5'>
            <NodeTasks
                node={node}
                local={local}
                standalone
                initialTab={initialTab}
                initialHistoryAt={initialHistoryAt}
            />
        </main>
    )
}

export default function TasksPage() {
    return (
        <Suspense
            fallback={
                <main className='min-h-dvh p-6 text-sm text-muted-foreground' role='status'>
                    Opening Task Manager…
                </main>
            }
        >
            <TaskManagerWindowContent />
        </Suspense>
    )
}
