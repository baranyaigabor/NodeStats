'use client'
import {
    DndContext,
    PointerSensor,
    useSensor,
    useSensors,
    useDraggable,
    useDndContext,
    useDroppable,
    pointerWithin,
    type DragEndEvent,
} from '@dnd-kit/core'
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { localNodeId } from '@/lib/native/desktop'
import { Collapsible, Dialog } from 'radix-ui'
import {
    LuContainer,
    LuChevronRight,
    LuEllipsis,
    LuFolder,
    LuFolderPlus,
    LuGripVertical,
    LuMonitor,
    LuPanelLeftClose,
    LuPlus,
    LuServer,
} from 'react-icons/lu'
import { online, type Folder, type NodeInfo, type Tree } from './data'
import {
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    supportsTaskManager,
    type WorkloadOperation,
} from '@fullstack-starter/shared'
import NodeContextMenu, { FolderContextMenu } from './NodeContextMenu'
import WorkloadTree from './WorkloadTree'
import type { WorkloadTarget } from './workload-hierarchy'
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, clampSidebarWidth } from './sidebar-width'
export type Editor =
    | { kind: 'pair' }
    | { kind: 'folder'; folder?: Folder }
    | { kind: 'node'; node: NodeInfo }
    | { kind: 'refresh'; node: NodeInfo; local?: boolean }
type Props = {
    tree: Tree
    selected: string
    local?: NodeInfo
    localNodeIds: ReadonlySet<string>
    canEdit: boolean
    localWorkloadActionsEnabled: boolean
    onSelect: (id: string, showTasks?: boolean) => void
    onOpenTasks?: (node: NodeInfo, isLocal: boolean) => void
    workload?: WorkloadTarget
    onWorkloadSelect: (nodeId: string, item: WorkloadTarget, operation?: WorkloadOperation) => void
    onEdit: (e: Editor) => void
    onNodeRefresh?: (node: NodeInfo, intervalMs: number | null, isLocal: boolean) => void
    onNodeDelete?: (node: NodeInfo) => void
    onMove: (node: NodeInfo, folderId: string | null, position: number) => void
    onFolderMove: (folder: Folder, position: number) => void
    onFolderDelete?: (folder: Folder) => void
    mobile: boolean
    close: () => void
    sidebarWidth?: number | null
    resizing?: boolean
    onSidebarWidthChange?: (width: number, persist: boolean) => void
    onSidebarWidthReset?: () => void
    onSidebarResizingChange?: (resizing: boolean) => void
}

function RowActionsButton({ name }: { name: string }) {
    return (
        <button
            type='button'
            className='tree-more'
            aria-label={`Actions for ${name}`}
            aria-haspopup='menu'
            onClick={({ currentTarget: button }) => {
                const { right, bottom } = button.getBoundingClientRect()
                button.focus({ preventScroll: true })
                // Open the enclosing Radix context menu at the button for both pointer and keyboard clicks.
                button.dispatchEvent(
                    new MouseEvent('contextmenu', {
                        bubbles: true,
                        cancelable: true,
                        clientX: right,
                        clientY: bottom,
                    }),
                )
            }}
        >
            <LuEllipsis aria-hidden='true' />
        </button>
    )
}

function Row({
    node,
    selected,
    canEdit,
    onSelect,
    onOpenTasks,
    onEdit,
    onNodeRefresh,
    onNodeDelete,
    workload,
}: { node: NodeInfo } & Pick<
    Props,
    'selected' | 'canEdit' | 'onSelect' | 'onOpenTasks' | 'onEdit' | 'onNodeRefresh' | 'onNodeDelete' | 'workload'
>) {
    const drag = useDraggable({ id: 'node-' + node.id, data: { node } })
    const drop = useDroppable({ id: 'before-' + node.id, data: { target: node } })
    const isLive = online(node.lastSeen, node.refreshIntervalMs)
    return (
        <NodeContextMenu
            name={node.name}
            onOpen={() => onSelect(node.id)}
            onTasks={
                supportsTaskManager(node)
                    ? () => (onOpenTasks ? onOpenTasks(node, false) : onSelect(node.id, true))
                    : undefined
            }
            onManage={canEdit ? () => onEdit({ kind: 'node', node }) : undefined}
            refreshIntervalMs={node.refreshIntervalMs}
            defaultRefreshMs={MONITOR_REFRESH_DEFAULT_MS}
            onRefreshChange={
                canEdit && onNodeRefresh ? (intervalMs) => onNodeRefresh(node, intervalMs, false) : undefined
            }
            onCustomRefresh={canEdit ? () => onEdit({ kind: 'refresh', node }) : undefined}
            onDelete={canEdit && onNodeDelete ? () => onNodeDelete(node) : undefined}
        >
            <div
                ref={drop.setNodeRef}
                className={
                    'tree-row' +
                    (selected === node.id ? ' selected' : '') +
                    (drop.isOver ? ' drop-before' : '') +
                    (drag.isDragging ? ' dragging' : '')
                }
            >
                <button
                    ref={drag.setNodeRef}
                    {...drag.attributes}
                    {...drag.listeners}
                    aria-label={'Drag ' + node.name}
                    className='grip'
                >
                    <LuGripVertical />
                </button>
                <button
                    className='node-link'
                    onClick={() => onSelect(node.id)}
                    aria-current={selected === node.id && !workload ? 'page' : undefined}
                >
                    {node.workload ? <LuContainer /> : <LuMonitor />}
                    <span>
                        {node.name}
                        {node.workload && <small>{node.workload}</small>}
                    </span>
                    <i
                        className={'status-dot ' + (isLive ? 'online' : '')}
                        aria-label={isLive ? 'Online' : 'Offline'}
                    />
                </button>
                <RowActionsButton name={node.name} />
            </div>
        </NodeContextMenu>
    )
}
function Group({ folder, nodes, props }: { folder: Folder | null; nodes: NodeInfo[]; props: Props }) {
    const [closed, setClosed] = useState(false)
    const drop = useDroppable({
        id: 'folder-' + (folder?.id || 'root'),
        data: { folderId: folder?.id ?? null, folder },
    })
    const drag = useDraggable({
        id: 'folder-drag-' + (folder?.id || 'root'),
        data: { folder },
        disabled: !folder || !props.canEdit,
    })
    const titleRow = (
        <div ref={drop.setNodeRef} className='group-title'>
            <Collapsible.Trigger className='folder-toggle'>
                <LuChevronRight className='collapse-chevron' aria-hidden='true' />
                {folder ? <LuFolder /> : <LuServer />}
                <span>{folder?.name || 'Ungrouped'}</span>
                <small>{nodes.length}</small>
            </Collapsible.Trigger>
            {folder && props.canEdit && (
                <>
                    <button
                        ref={drag.setNodeRef}
                        {...drag.attributes}
                        {...drag.listeners}
                        className='grip'
                        aria-label={'Drag folder ' + folder.name}
                    >
                        <LuGripVertical />
                    </button>
                    <RowActionsButton name={`folder ${folder.name}`} />
                </>
            )}
        </div>
    )
    return (
        <Collapsible.Root asChild open={!closed} onOpenChange={(open) => setClosed(!open)}>
            <section className={'tree-group' + (drop.isOver ? ' drop-group' : '')}>
                {folder && props.canEdit ? (
                    <FolderContextMenu
                        name={folder.name}
                        onManage={() => props.onEdit({ kind: 'folder', folder })}
                        onDelete={props.onFolderDelete ? () => props.onFolderDelete?.(folder) : undefined}
                    >
                        {titleRow}
                    </FolderContextMenu>
                ) : (
                    titleRow
                )}
                <Collapsible.Content className='motion-collapse'>
                    {nodes.map((node) => (
                        <div key={node.id}>
                            <Row node={node} {...props} />
                            <WorkloadTree
                                items={node.workloads}
                                selected={props.selected === node.id ? props.workload?.id : undefined}
                                onSelect={(item) => props.onWorkloadSelect(node.id, item)}
                                onAction={
                                    props.canEdit
                                        ? (item, operation) => props.onWorkloadSelect(node.id, item, operation)
                                        : undefined
                                }
                            />
                        </div>
                    ))}
                </Collapsible.Content>
            </section>
        </Collapsible.Root>
    )
}
function UngroupedDropTarget() {
    const { active } = useDndContext()
    const moving = active?.data.current?.node as NodeInfo | undefined
    const enabled = Boolean(moving?.folderId)
    const drop = useDroppable({ id: 'folder-root', data: { folderId: null }, disabled: !enabled })
    if (!enabled) return null

    return (
        <div
            ref={drop.setNodeRef}
            className={
                'mx-1 mb-2 rounded-md border border-dashed px-3 py-2 text-xs ' +
                (drop.isOver ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground')
            }
        >
            Drop here to ungroup
        </div>
    )
}
export default function Sidebar(props: Props) {
    const { tree, mobile, onEdit, local, localNodeIds, canEdit } = props
    const nodes = tree.nodes.filter(({ id }) => !localNodeIds.has(id))
    const ungrouped = nodes.filter((node) => node.folderId === null).sort((a, b) => a.position - b.position)
    const total = nodes.length + Number(Boolean(local))
    const onlineCount =
        nodes.filter((node) => online(node.lastSeen, node.refreshIntervalMs)).length +
        Number(online(local?.lastSeen ?? null, local?.refreshIntervalMs))
    const sensors = useSensors(useSensor(PointerSensor))
    const sideRef = useRef<HTMLElement>(null)
    const dragStateRef = useRef<{ startX: number; startWidth: number; lastWidth: number } | null>(null)
    const currentWidth = () =>
        Math.round(sideRef.current?.getBoundingClientRect().width ?? props.sidebarWidth ?? SIDEBAR_DEFAULT_WIDTH)
    const viewportWidth = () => (typeof window === 'undefined' ? undefined : window.innerWidth)
    function startResize(e: PointerEvent<HTMLDivElement>) {
        if (e.button !== 0 || !props.onSidebarWidthChange) return
        e.preventDefault()
        e.currentTarget.setPointerCapture?.(e.pointerId)
        const startWidth = currentWidth()
        dragStateRef.current = { startX: e.clientX, startWidth, lastWidth: startWidth }
        props.onSidebarResizingChange?.(true)
    }
    function moveResize(e: PointerEvent<HTMLDivElement>) {
        const drag = dragStateRef.current
        if (!drag || !props.onSidebarWidthChange) return
        const next = clampSidebarWidth(drag.startWidth + (e.clientX - drag.startX), viewportWidth())
        drag.lastWidth = next
        props.onSidebarWidthChange(next, false)
    }
    function finishResize() {
        const drag = dragStateRef.current
        if (!drag) return
        dragStateRef.current = null
        props.onSidebarWidthChange?.(drag.lastWidth, true)
        props.onSidebarResizingChange?.(false)
    }
    function resizeByKey(e: KeyboardEvent<HTMLDivElement>) {
        if (!props.onSidebarWidthChange) return
        const step = e.shiftKey ? 32 : 16
        let next: number | undefined
        switch (e.key) {
            case 'ArrowLeft':
                next = clampSidebarWidth(currentWidth() - step, viewportWidth())
                break
            case 'ArrowRight':
                next = clampSidebarWidth(currentWidth() + step, viewportWidth())
                break
            case 'Home':
                next = SIDEBAR_MIN_WIDTH
                break
            case 'End':
                next = clampSidebarWidth(SIDEBAR_MAX_WIDTH, viewportWidth())
                break
            case '0':
                e.preventDefault()
                props.onSidebarWidthReset?.()
                return
            default:
                return
        }
        e.preventDefault()
        props.onSidebarWidthChange(next, true)
    }
    function ended(e: DragEndEvent) {
        const moving = e.active.data.current,
            over = e.over?.data.current
        if (!moving || !over) return
        if (moving.folder && over.folder) props.onFolderMove(moving.folder, over.folder.position)
        if (!moving.node) return
        const target = over.target as NodeInfo | undefined
        const folderId = target ? target.folderId : over.folderId
        if (folderId === undefined || target?.id === moving.node.id) return
        const siblings = tree.nodes.filter((n) => n.folderId === folderId && n.id !== moving.node.id)
        const index = target ? siblings.findIndex((n) => n.id === target.id) : siblings.length
        // Dropping on a later sibling moves the dragged row into that sibling's original slot.
        props.onMove(
            moving.node,
            folderId,
            index + (target && moving.node.folderId === folderId && moving.node.position < target.position ? 1 : 0),
        )
    }
    const rail = (drawer: boolean) => (
        <aside ref={drawer ? undefined : sideRef} className={'side' + (drawer ? ' shown' : '')} aria-label='Nodes'>
            {drawer && <Dialog.Title className='sr-only'>Nodes</Dialog.Title>}
            <div className='side-head'>
                <span className='side-symbol'>
                    <LuServer />
                </span>
                <h2>Nodes</h2>
                <span className='count'>{total}</span>
                <button aria-label='Close nodes' className='icon-btn mobile-only' onClick={props.close}>
                    <LuPanelLeftClose />
                </button>
            </div>
            {(canEdit || local) && (
                <div className='side-actions'>
                    <button className='outline-btn' onClick={() => onEdit({ kind: 'pair' })}>
                        <LuPlus />
                        Connect node
                    </button>
                    {canEdit && (
                        <button
                            className='icon-btn framed'
                            title='New folder'
                            aria-label='New folder'
                            onClick={() => onEdit({ kind: 'folder' })}
                        >
                            <LuFolderPlus />
                        </button>
                    )}
                </div>
            )}
            <div className='tree'>
                {local && (
                    <section className='side-local' aria-label='This machine'>
                        <h3>This machine</h3>
                        <NodeContextMenu
                            name={local.name}
                            onOpen={() => props.onSelect(local.id)}
                            onTasks={
                                supportsTaskManager(local, true)
                                    ? () =>
                                          props.onOpenTasks
                                              ? props.onOpenTasks(local, true)
                                              : props.onSelect(local.id, true)
                                    : undefined
                            }
                            onManage={
                                canEdit && local.id !== localNodeId
                                    ? () => onEdit({ kind: 'node', node: local })
                                    : undefined
                            }
                            refreshIntervalMs={local.refreshIntervalMs}
                            defaultRefreshMs={MONITOR_REFRESH_LOCAL_DEFAULT_MS}
                            onRefreshChange={
                                props.onNodeRefresh
                                    ? (intervalMs) => props.onNodeRefresh?.(local, intervalMs, true)
                                    : undefined
                            }
                            onCustomRefresh={() => onEdit({ kind: 'refresh', node: local, local: true })}
                        >
                            <div className={'tree-row local-row' + (props.selected === local.id ? ' selected' : '')}>
                                <button
                                    className='node-link'
                                    aria-current={props.selected === local.id && !props.workload ? 'page' : undefined}
                                    onClick={() => props.onSelect(local.id)}
                                >
                                    <LuMonitor aria-hidden='true' />
                                    <span>{local.name}</span>
                                    <i
                                        className={
                                            'status-dot ' +
                                            (online(local.lastSeen, local.refreshIntervalMs) ? 'online' : '')
                                        }
                                        aria-label={
                                            online(local.lastSeen, local.refreshIntervalMs)
                                                ? 'Live'
                                                : 'Waiting for readings'
                                        }
                                    />
                                </button>
                                {canEdit && local.id !== localNodeId && <RowActionsButton name={local.name} />}
                            </div>
                        </NodeContextMenu>
                        <WorkloadTree
                            items={local.workloads}
                            selected={props.selected === local.id ? props.workload?.id : undefined}
                            onSelect={(item) => props.onWorkloadSelect(local.id, item)}
                            onAction={
                                props.localWorkloadActionsEnabled
                                    ? (item, operation) => props.onWorkloadSelect(local.id, item, operation)
                                    : undefined
                            }
                        />
                    </section>
                )}
                <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={ended}>
                    {ungrouped.length > 0 ? (
                        <Group folder={null} nodes={ungrouped} props={props} />
                    ) : (
                        <UngroupedDropTarget />
                    )}
                    {tree.folders.map((folder) => (
                        <Group
                            key={folder.id}
                            folder={folder}
                            nodes={nodes
                                .filter((n) => n.folderId === folder.id)
                                .sort((a, b) => a.position - b.position)}
                            props={props}
                        />
                    ))}
                </DndContext>
            </div>
            <div className='side-foot'>
                <span className={'status-dot' + (onlineCount ? ' online' : '')} aria-hidden='true' />
                {onlineCount} online<span>/</span>
                {total} total
            </div>
            {!drawer && props.onSidebarWidthChange && (
                <div
                    role='separator'
                    aria-orientation='vertical'
                    aria-label='Resize sidebar'
                    aria-valuemin={SIDEBAR_MIN_WIDTH}
                    aria-valuemax={SIDEBAR_MAX_WIDTH}
                    aria-valuenow={props.sidebarWidth ?? SIDEBAR_DEFAULT_WIDTH}
                    tabIndex={0}
                    title='Drag to resize sidebar (double-click to reset)'
                    className={'side-resizer' + (props.resizing ? ' active' : '')}
                    onPointerDown={startResize}
                    onPointerMove={moveResize}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onLostPointerCapture={finishResize}
                    onDoubleClick={() => props.onSidebarWidthReset?.()}
                    onKeyDown={resizeByKey}
                />
            )}
        </aside>
    )
    return (
        <>
            {rail(false)}
            <Dialog.Root
                open={mobile}
                onOpenChange={(value) => {
                    if (!value) props.close()
                }}
            >
                <Dialog.Portal>
                    <Dialog.Overlay className='mobile-shade' />
                    <Dialog.Content asChild aria-describedby={undefined}>
                        {rail(true)}
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </>
    )
}
