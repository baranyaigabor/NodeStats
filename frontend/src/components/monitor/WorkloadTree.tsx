import { Collapsible } from 'radix-ui'
import { useMemo, useState, type ReactNode } from 'react'
import { IconBase, type IconBaseProps } from 'react-icons'
import { LuBoxes, LuChevronRight, LuContainer, LuFolder, LuLayers, LuMonitor, LuNetwork } from 'react-icons/lu'
import { SiDocker, SiKubernetes } from 'react-icons/si'
import type { MonitorWorkload, WorkloadOperation } from '@fullstack-starter/shared'
import NodeContextMenu from './NodeContextMenu'
import { canManageWorkload, workloadHierarchy, type WorkloadBranch, type WorkloadTarget } from './workload-hierarchy'

export const workloadGroups = [
    { kind: 'docker', name: 'Docker' },
    { kind: 'kubernetes', name: 'Kubernetes' },
    { kind: 'vm', name: 'Virtual machines' },
] as const

// The Kubernetes resource symbol is a box inside a seven-sided outline.
function PodIcon(props: IconBaseProps) {
    return (
        <IconBase viewBox='0 0 24 24' {...props}>
            <path
                d='m12 2 8 3.9 2 8.6-5.5 7H7.5l-5.5-7 2-8.6L12 2Z'
                fill='none'
                stroke='currentColor'
                strokeLinejoin='round'
                strokeWidth='1.7'
            />
            <path d='m12 7-4.5 2 4.5 2 4.5-2L12 7Zm-4.5 3.3 3.8 1.7v5l-3.8-2.3v-4.4Zm9 0-3.8 1.7v5l3.8-2.3v-4.4Z' />
        </IconBase>
    )
}

function workloadIcon(item: MonitorWorkload) {
    switch (item.level) {
        case 'Docker runtime':
            return SiDocker
        case 'Docker Compose project':
            return LuLayers
        case 'Kubernetes cluster':
            return SiKubernetes
        case 'Kubernetes namespace':
            return LuFolder
        case 'Docker service':
        case 'Kubernetes service':
            return LuNetwork
        case 'Kubernetes container':
            return LuContainer
        default:
            if (item.kind === 'docker') return LuContainer
            if (item.kind === 'kubernetes') return item.deployment ? LuBoxes : PodIcon
            return LuMonitor
    }
}

function Branch({
    label,
    children,
    count,
    folderRow,
}: {
    label: string
    children: ReactNode
    count: number
    folderRow: ReactNode
}) {
    const [open, setOpen] = useState(false)
    return (
        <Collapsible.Root className='workload-entry' open={open} onOpenChange={setOpen}>
            <div className='workload-entry-row workload-branch'>
                <Collapsible.Trigger
                    className='workload-disclosure icon-btn'
                    aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}
                >
                    <LuChevronRight className='collapse-chevron' aria-hidden='true' />
                </Collapsible.Trigger>
                {folderRow}
                <small aria-label={`${count} items`}>{count}</small>
            </div>
            <Collapsible.Content forceMount inert={!open} className='workload-folder-content'>
                <div className='workload-children'>{children}</div>
            </Collapsible.Content>
        </Collapsible.Root>
    )
}

export default function WorkloadTree({
    items,
    selected,
    onSelect,
    onAction,
}: {
    items?: MonitorWorkload[]
    selected?: string
    onSelect: (item: WorkloadTarget) => void
    onAction?: (item: WorkloadTarget, operation: WorkloadOperation) => void
}) {
    const branches = useMemo(() => (items?.length ? workloadHierarchy(items) : []), [items])
    if (!items?.length) return null

    function row(branch: WorkloadBranch): ReactNode {
        const { item, label = item.name, children } = branch
        const Icon = workloadIcon(item)
        const isVirtualMachineFolder = item.id === 'vm'
        const selectedRow = selected === item.id
        const name = item.inferred ? `${item.name} (inferred from container names)` : item.name
        const content = isVirtualMachineFolder ? (
            <span className='workload-folder-label'>
                <Icon aria-hidden='true' />
                <span className='min-w-0 truncate'>{label}</span>
            </span>
        ) : (
            <div className={'tree-row workload-row' + (selectedRow ? ' selected' : '')}>
                <button
                    type='button'
                    className='node-link'
                    title={name}
                    aria-current={selectedRow ? 'page' : undefined}
                    onClick={() => onSelect(item)}
                >
                    <Icon aria-hidden='true' />
                    <span>{label}</span>
                    {!children?.length && (
                        <i
                            className={'status-dot' + (item.running ? ' online' : '')}
                            aria-label={item.running ? 'Running' : 'Stopped'}
                        />
                    )}
                </button>
            </div>
        )
        const node = canManageWorkload(item) ? (
            <NodeContextMenu
                name={item.name}
                workload={item}
                onOpen={() => onSelect(item)}
                onWorkloadAction={onAction && ((operation) => onAction(item, operation))}
            >
                {content}
            </NodeContextMenu>
        ) : (
            content
        )
        return children?.length ? (
            <Branch key={item.id} label={label} count={children.length} folderRow={node}>
                {children.map(row)}
            </Branch>
        ) : (
            <div key={item.id} className='workload-entry'>
                <div className='workload-entry-row'>{node}</div>
            </div>
        )
    }

    return <div className='workload-tree'>{branches.map(row)}</div>
}
