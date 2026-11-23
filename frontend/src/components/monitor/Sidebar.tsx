'use client'
import {
    DndContext,
    PointerSensor,
    useSensor,
    useSensors,
    useDraggable,
    useDroppable,
    pointerWithin,
    type DragEndEvent,
} from '@dnd-kit/core'
import { useState } from 'react'
import { Dialog, DropdownMenu } from 'radix-ui'
import {
    LuBox,
    LuCheck,
    LuChevronDown,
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
export type Editor = { kind: 'pair' } | { kind: 'folder'; folder?: Folder } | { kind: 'node'; node: NodeInfo }
type Props = {
    tree: Tree
    selected: string
    onSelect: (id: string) => void
    onEdit: (e: Editor) => void
    onMove: (node: NodeInfo, folderId: string | null, position: number) => void
    onFolderMove: (folder: Folder, position: number) => void
    mobile: boolean
    close: () => void
}
function Row({
    node,
    selected,
    onSelect,
    onEdit,
}: { node: NodeInfo } & Pick<Props, 'selected' | 'onSelect' | 'onEdit'>) {
    const drag = useDraggable({ id: 'node-' + node.id, data: { node } })
    const drop = useDroppable({ id: 'before-' + node.id, data: { target: node } })
    return (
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
                aria-current={selected === node.id ? 'page' : undefined}
            >
                {node.workload ? <LuBox /> : <LuMonitor />}
                <span>
                    {node.name}
                    {node.workload && <small>{node.workload}</small>}
                </span>
                <i
                    className={'status-dot ' + (online(node.lastSeen) ? 'online' : '')}
                    aria-label={online(node.lastSeen) ? 'Online' : 'Offline'}
                />
            </button>
            <button
                className='tree-more'
                aria-label={'Manage ' + node.name}
                onClick={() => onEdit({ kind: 'node', node })}
            >
                <LuEllipsis />
            </button>
        </div>
    )
}
function Group({ folder, nodes, props }: { folder: Folder | null; nodes: NodeInfo[]; props: Props }) {
    const [closed, setClosed] = useState(false)
    const drop = useDroppable({
        id: 'folder-' + (folder?.id || 'root'),
        data: { folderId: folder?.id ?? null, folder },
    })
    const drag = useDraggable({ id: 'folder-drag-' + (folder?.id || 'root'), data: { folder }, disabled: !folder })
    return (
        <section className={'tree-group' + (drop.isOver ? ' drop-group' : '')}>
            <div ref={drop.setNodeRef} className='group-title'>
                <button className='folder-toggle' onClick={() => setClosed(!closed)} aria-expanded={!closed}>
                    {closed ? <LuChevronRight /> : <LuChevronDown />}
                    {folder ? <LuFolder /> : <LuServer />}
                    <span>{folder?.name || 'Ungrouped'}</span>
                    <small>{nodes.length}</small>
                </button>
                {folder && (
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
                        <button
                            className='tree-more'
                            aria-label={'Manage folder ' + folder.name}
                            onClick={() => props.onEdit({ kind: 'folder', folder })}
                        >
                            <LuEllipsis />
                        </button>
                    </>
                )}
            </div>
            {!closed && nodes.map((node) => <Row key={node.id} node={node} {...props} />)}
        </section>
    )
}
export default function Sidebar(props: Props) {
    const { tree, mobile, onEdit } = props
    const sensors = useSensors(useSensor(PointerSensor))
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
    const rail = (
        <aside className={'side' + (mobile ? ' shown' : '')} aria-label='Nodes'>
            <div className='side-head'>
                <span className='side-symbol'>
                    <LuServer />
                </span>
                <h2>Nodes</h2>
                <span className='count'>{tree.nodes.length}</span>
                <button aria-label='Close nodes' className='icon-btn mobile-only' onClick={props.close}>
                    <LuPanelLeftClose />
                </button>
            </div>
            <div className='side-actions'>
                <button className='outline-btn' onClick={() => onEdit({ kind: 'pair' })}>
                    <LuPlus />
                    Connect node
                </button>
                <button
                    className='icon-btn framed'
                    title='New folder'
                    aria-label='New folder'
                    onClick={() => onEdit({ kind: 'folder' })}
                >
                    <LuFolderPlus />
                </button>
            </div>
            <div className='tree'>
                <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={ended}>
                    {[null, ...tree.folders].map((folder) => (
                        <Group
                            key={folder?.id || 'root'}
                            folder={folder}
                            nodes={tree.nodes
                                .filter((n) => n.folderId === (folder?.id ?? null))
                                .sort((a, b) => a.position - b.position)}
                            props={props}
                        />
                    ))}
                </DndContext>
            </div>
            <div className='side-foot'>
                <span className='status-dot online' />
                {tree.nodes.filter((n) => online(n.lastSeen)).length} online<span>/</span>
                {tree.nodes.length} total
            </div>
        </aside>
    )
    if (!mobile) return rail
    return (
        <Dialog.Root
            open
            onOpenChange={(value) => {
                if (!value) props.close()
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className='mobile-shade' />
                <Dialog.Content aria-describedby={undefined}>
                    <Dialog.Title className='sr-only'>Nodes</Dialog.Title>
                    {rail}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
export function RangeMenu<T extends string>({
    value,
    items,
    onChange,
    labels,
}: {
    value: T
    items: readonly T[]
    onChange: (v: T) => void
    labels: Record<T, string>
}) {
    return (
        <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
                <button className='outline-btn'>
                    {labels[value]}
                    <LuChevronDown />
                </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content className='pop-menu' align='end' sideOffset={6}>
                    {items.map((v) => (
                        <DropdownMenu.Item key={v} onSelect={() => onChange(v)}>
                            {labels[v]}
                            {value === v && <LuCheck />}
                        </DropdownMenu.Item>
                    ))}
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    )
}
