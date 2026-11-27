'use client'

import type { ReactElement } from 'react'
import { ContextMenu } from 'radix-ui'
import {
    LuActivity,
    LuArrowUpRight,
    LuCheck,
    LuChevronRight,
    LuFileText,
    LuPlay,
    LuRotateCw,
    LuSettings,
    LuSlidersHorizontal,
    LuSquare,
    LuTimer,
    LuTrash2,
} from 'react-icons/lu'
import {
    formatRefreshInterval,
    MONITOR_REFRESH_DEFAULT_MS,
    type MonitorWorkload,
    type WorkloadOperation,
} from '@fullstack-starter/shared'
import { refreshPresetsMs } from './data'

export const workloadActionLabels = { start: 'Start', stop: 'Stop', restart: 'Restart', logs: 'Get logs' }

export function workloadOperations(item: MonitorWorkload, running = item.running): WorkloadOperation[] {
    if (item.kind === 'vm') return []
    if (item.kind !== 'docker' && !item.deployment) return ['logs']
    return running ? ['stop', 'restart', 'logs'] : ['start', 'logs']
}

const icons = { start: LuPlay, stop: LuSquare, restart: LuRotateCw, logs: LuFileText }

export default function NodeContextMenu({
    name,
    children,
    onOpen,
    onTasks,
    onManage,
    refreshIntervalMs,
    defaultRefreshMs = MONITOR_REFRESH_DEFAULT_MS,
    onRefreshChange,
    onCustomRefresh,
    workload,
    onWorkloadAction,
    onDelete,
}: {
    name: string
    children: ReactElement
    onOpen: () => void
    onTasks?: () => void
    onManage?: () => void
    refreshIntervalMs?: number | null
    defaultRefreshMs?: number
    onRefreshChange?: (intervalMs: number | null) => void
    onCustomRefresh?: () => void
    workload?: MonitorWorkload
    onWorkloadAction?: (operation: WorkloadOperation) => void
    onDelete?: () => void
}) {
    const operations = workload && onWorkloadAction ? workloadOperations(workload) : []
    const currentRefresh = formatRefreshInterval(refreshIntervalMs ?? defaultRefreshMs)
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
            <ContextMenu.Portal>
                <ContextMenu.Content
                    className='pop-menu node-context-menu'
                    aria-label={`${name} actions`}
                    collisionPadding={8}
                >
                    <ContextMenu.Label className='node-context-label' title={name}>
                        {name}
                    </ContextMenu.Label>
                    <ContextMenu.Item onSelect={onOpen}>
                        <LuArrowUpRight aria-hidden='true' /> Open overview
                    </ContextMenu.Item>
                    {onTasks && (
                        <ContextMenu.Item onSelect={onTasks}>
                            <LuActivity aria-hidden='true' /> Task Manager
                        </ContextMenu.Item>
                    )}
                    {onManage && (
                        <ContextMenu.Item onSelect={onManage}>
                            <LuSettings aria-hidden='true' /> Manage node
                        </ContextMenu.Item>
                    )}
                    {onRefreshChange && (
                        <ContextMenu.Sub>
                            <ContextMenu.SubTrigger className='node-context-subtrigger'>
                                <span className='node-context-subtrigger-label'>
                                    <LuTimer aria-hidden='true' /> Refresh rate
                                </span>
                                <span className='node-context-value'>{currentRefresh}</span>
                                <LuChevronRight className='node-context-chevron' aria-hidden='true' />
                            </ContextMenu.SubTrigger>
                            <ContextMenu.Portal>
                                <ContextMenu.SubContent
                                    className='pop-menu node-context-menu node-refresh-submenu'
                                    sideOffset={4}
                                    collisionPadding={8}
                                >
                                    <ContextMenu.Item
                                        className='node-refresh-option'
                                        onSelect={() => onRefreshChange(null)}
                                    >
                                        <span>Auto ({formatRefreshInterval(defaultRefreshMs)})</span>
                                        {refreshIntervalMs == null && <LuCheck aria-hidden='true' />}
                                    </ContextMenu.Item>
                                    <ContextMenu.Separator className='node-context-divider' />
                                    {refreshPresetsMs.map((ms) => (
                                        <ContextMenu.Item
                                            key={ms}
                                            className='node-refresh-option'
                                            onSelect={() => onRefreshChange(ms)}
                                        >
                                            <span>{formatRefreshInterval(ms)}</span>
                                            {refreshIntervalMs === ms && <LuCheck aria-hidden='true' />}
                                        </ContextMenu.Item>
                                    ))}
                                    {onCustomRefresh && (
                                        <>
                                            <ContextMenu.Separator className='node-context-divider' />
                                            <ContextMenu.Item onSelect={onCustomRefresh}>
                                                <LuSlidersHorizontal aria-hidden='true' /> Custom…
                                            </ContextMenu.Item>
                                        </>
                                    )}
                                </ContextMenu.SubContent>
                            </ContextMenu.Portal>
                        </ContextMenu.Sub>
                    )}
                    {operations.length > 0 && <ContextMenu.Separator className='node-context-divider' />}
                    {operations.map((operation) => {
                        const Icon = icons[operation]
                        return (
                            <ContextMenu.Item key={operation} onSelect={() => onWorkloadAction?.(operation)}>
                                <Icon aria-hidden='true' /> {workloadActionLabels[operation]}
                            </ContextMenu.Item>
                        )
                    })}
                    {onDelete && (
                        <>
                            <ContextMenu.Separator className='node-context-divider' />
                            <ContextMenu.Item className='destructive' onSelect={onDelete}>
                                <LuTrash2 aria-hidden='true' /> Remove node
                            </ContextMenu.Item>
                        </>
                    )}
                </ContextMenu.Content>
            </ContextMenu.Portal>
        </ContextMenu.Root>
    )
}

export function FolderContextMenu({
    name,
    children,
    onManage,
    onDelete,
}: {
    name: string
    children: ReactElement
    onManage?: () => void
    onDelete?: () => void
}) {
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
            <ContextMenu.Portal>
                <ContextMenu.Content
                    className='pop-menu node-context-menu'
                    aria-label={`${name} folder actions`}
                    collisionPadding={8}
                >
                    <ContextMenu.Label className='node-context-label' title={name}>
                        {name}
                    </ContextMenu.Label>
                    {onManage && (
                        <ContextMenu.Item onSelect={onManage}>
                            <LuSettings aria-hidden='true' /> Manage folder
                        </ContextMenu.Item>
                    )}
                    {onManage && onDelete && <ContextMenu.Separator className='node-context-divider' />}
                    {onDelete && (
                        <ContextMenu.Item className='destructive' onSelect={onDelete}>
                            <LuTrash2 aria-hidden='true' /> Delete folder
                        </ContextMenu.Item>
                    )}
                </ContextMenu.Content>
            </ContextMenu.Portal>
        </ContextMenu.Root>
    )
}
