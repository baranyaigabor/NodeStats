'use client'
import Link from 'next/link'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import {
    LuActivity,
    LuArrowUpRight,
    LuBox,
    LuChevronDown,
    LuChevronRight,
    LuCircleGauge,
    LuCpu,
    LuEthernetPort,
    LuHardDrive,
    LuLayers,
    LuMemoryStick,
    LuMonitor,
    LuPanelLeftOpen,
    LuPlus,
    LuRadio,
    LuServer,
    LuThermometer,
    LuZap,
} from 'react-icons/lu'
import { useSession } from '@/lib/use-session'
import Sidebar, { type Editor } from './Sidebar'
import EditorDialog from './EditorDialog'
import Timeline, { type Batch } from './Timeline'
import {
    clock,
    colors,
    fmt,
    groupNames,
    monitor,
    online,
    overview,
    primary,
    type Folder,
    type Group,
    type NodeInfo,
    type Reading,
    type Point,
    type Sample,
    type Tree,
} from './data'

const icons = {
    cpu: LuCpu,
    gpu: LuCircleGauge,
    memory: LuMemoryStick,
    power: LuZap,
    temperature: LuThermometer,
    storage: LuHardDrive,
    network: LuEthernetPort,
    system: LuServer,
}
const emptyTree: Tree = { nodes: [], folders: [] }
function Empty({ connect }: { connect: () => void }) {
    return (
        <section className='empty-setup'>
            <LuServer className='setup-server' aria-hidden='true' />
            <div className='empty-text'>
                <h1>Connect your first node</h1>
                <p>Start the client on your machine, then enter its pairing code here to see live readings.</p>
                <div className='setup-actions'>
                    <button className='primary-btn' onClick={connect}>
                        <LuPlus />
                        Connect node
                    </button>
                    <Link className='back-link' href='/downloads'>
                        Get the client <LuArrowUpRight />
                    </Link>
                </div>
            </div>
        </section>
    )
}
function MiniTrend({ points, resolution }: { points: Point[]; resolution: number }) {
    if (points.length < 2) return <span className='mini-trend empty' aria-hidden='true' />
    const start = Date.parse(points[0].at),
        span = Date.parse(points[points.length - 1].at) - start
    const values = points.map((point) => point.value)
    const min = Math.min(...values),
        max = Math.max(...values)
    const path = points
        .map((point, i) => {
            const time = Date.parse(point.at)
            const gap = i === 0 || time - Date.parse(points[i - 1].at) > resolution * 1600
            const x = (100 * (time - start)) / (span || 1),
                y = max === min ? 11 : 19 - (16 * (point.value - min)) / (max - min)
            return (gap ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1)
        })
        .join(' ')
    return (
        <svg aria-hidden='true' className='mini-trend' viewBox='0 0 100 22' preserveAspectRatio='none'>
            <path d={path} fill='none' stroke='currentColor' vectorEffect='non-scaling-stroke' strokeWidth='1.4' />
        </svg>
    )
}
function MetricTile({
    group,
    reading,
    history,
    selected,
    onPick,
}: {
    group: Group
    reading?: Reading
    history: Batch | null
    selected: boolean
    onPick: () => void
}) {
    const Icon = icons[group]
    return (
        <button
            className={'metric-tile' + (selected ? ' active' : '')}
            style={{ '--signal': colors[group] } as CSSProperties}
            onClick={onPick}
            aria-pressed={selected}
            disabled={!reading}
            title={reading?.label || 'No sensor reported'}
        >
            <span className='tile-head'>
                <Icon />
                {groupNames[group]}
            </span>
            <b>{fmt(reading?.value, reading?.unit)}</b>
            <span className='tile-detail'>{reading?.value == null ? 'Unavailable' : reading.label}</span>
            <MiniTrend
                points={reading ? history?.series[reading.key] || [] : []}
                resolution={history?.resolutionSeconds || 2}
            />
        </button>
    )
}
function SensorGroup({
    group,
    list,
    selected,
    onPick,
}: {
    group: Group
    list: Reading[]
    selected: string
    onPick: (key: string) => void
}) {
    const [open, setOpen] = useState(false)
    const Icon = icons[group]
    return (
        <section className='sensor-group'>
            <button className='sensor-toggle' aria-expanded={open} onClick={() => setOpen(!open)}>
                <span className='sensor-icon' style={{ color: colors[group] }}>
                    <Icon />
                </span>
                <b>{groupNames[group]}</b>
                <span>
                    {list.length} {list.length === 1 ? 'reading' : 'readings'}
                </span>
                {open ? <LuChevronDown /> : <LuChevronRight />}
            </button>
            {open && (
                <div className='sensor-rows'>
                    {list.map((m) => (
                        <button
                            key={m.key}
                            aria-pressed={selected === m.key}
                            onClick={() => onPick(m.key)}
                            className={'sensor-row' + (selected === m.key ? ' current' : '')}
                        >
                            <span>
                                {m.label}
                                <small>{m.value == null ? m.reason || 'Unavailable on this node' : m.scope}</small>
                            </span>
                            <b>{fmt(m.value, m.unit)}</b>
                            <LuArrowUpRight />
                        </button>
                    ))}
                </div>
            )}
        </section>
    )
}
function withCoreDisplayLabel(reading: Reading): Reading {
    const match = /^cpu\.(core|frequency)\.(\d+)$/.exec(reading.key)
    if (!match) return reading
    const number = Number(match[2]) + 1
    return { ...reading, label: match[1] === 'frequency' ? `Core ${number} clock` : `Core ${number}` }
}

function NodeView({ node, folderName }: { node: NodeInfo; folderName?: string }) {
    const [sample, setSample] = useState<Sample | null>(null),
        [error, setError] = useState('')
    const [selected, setSelected] = useState('cpu.usage')
    const [history, setHistory] = useState<Batch | null>(null)
    const graph = useRef<HTMLDivElement>(null)
    useEffect(() => {
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        async function read() {
            try {
                const result = await monitor<Sample>('/nodes/' + node.id + '/live', 'GET', undefined, controller.signal)
                if (!controller.signal.aborted) {
                    setSample({ ...result, metrics: result.metrics.map(withCoreDisplayLabel) })
                    setError('')
                }
            } catch (e) {
                if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load readings.')
            } finally {
                if (!controller.signal.aborted) timer = setTimeout(read, 2000)
            }
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [node.id])
    const metrics = sample?.metrics || [],
        metric = metrics.find((m) => m.key === selected) || primary('cpu', metrics) || metrics[0]
    const isOnline = online(sample?.at || node.lastSeen)
    const groups = Object.keys(groupNames) as Group[]
    const cores = metrics
        .filter((m) => /^cpu\.core\.\d+$/.test(m.key) && m.unit === '%')
        .sort((a, b) => Number(a.key.split('.').at(-1)) - Number(b.key.split('.').at(-1)))
    return (
        <>
            <div className='crumb'>
                <LuLayers />
                Workspace
                <LuChevronRight />
                {folderName || 'Ungrouped'}
            </div>
            <div className='node-heading'>
                <div>
                    <h1>{node.name}</h1>
                    <div className='node-meta'>
                        <span>
                            <LuMonitor />
                            {node.osVersion || node.platform}
                        </span>
                        {node.arch && <span>{node.arch}</span>}
                        {node.workload && (
                            <span>
                                <LuBox />
                                {node.workload}
                            </span>
                        )}
                    </div>
                </div>
                <span className={'live-state' + (isOnline ? ' online' : '')}>
                    <i className={'status-dot ' + (isOnline ? 'online' : '')} />
                    {isOnline ? 'Live' : sample?.at || node.lastSeen ? 'Offline' : 'Paired'}
                </span>
            </div>
            <div className='overview-title'>
                <h2>Signal monitor</h2>
                <span>
                    <LuRadio />
                    {sample?.at ? 'Last sample ' + clock(sample.at) : 'Awaiting first sample'}
                </span>
            </div>
            {error && (
                <p role='alert' className='inline-error'>
                    {error} Retrying…
                </p>
            )}
            <div className='monitor-console'>
                <div className='main-trace' ref={graph}>
                    {metric ? (
                        <Timeline nodeId={node.id} metric={metric} metrics={metrics} onSeries={setHistory} />
                    ) : (
                        <div className='waiting-panel'>
                            <LuActivity />
                            <h2>{sample ? 'Waiting for the first sample' : 'Loading readings…'}</h2>
                            {sample && <p>The graph starts when this client sends a reading.</p>}
                        </div>
                    )}
                </div>
                <section className='channel-bank' aria-label='Sensor selection'>
                    <h3>Sensor channels</h3>
                    <div className='metric-strip'>
                        {overview.map((group) => {
                            const m = primary(group, metrics)
                            return (
                                <MetricTile
                                    key={group}
                                    group={group}
                                    reading={m}
                                    history={history}
                                    selected={!!m && m.key === metric?.key}
                                    onPick={() => m && setSelected(m.key)}
                                />
                            )
                        })}
                    </div>
                </section>
            </div>
            {cores.length > 0 && (
                <section className='cores'>
                    <div className='overview-title'>
                        <h2>CPU cores</h2>
                        <span>{cores.length} logical cores</span>
                    </div>
                    <div className='core-grid'>
                        {cores.map((core) => (
                            <button
                                key={core.key}
                                className='core-cell'
                                aria-pressed={metric?.key === core.key}
                                aria-label={core.label + ' ' + fmt(core.value, core.unit)}
                                onClick={() => {
                                    setSelected(core.key)
                                    graph.current?.scrollIntoView({ block: 'nearest' })
                                }}
                            >
                                <span>{Number(core.key.split('.').at(-1)) + 1}</span>
                                <b>{fmt(core.value, core.unit)}</b>
                                <i
                                    aria-hidden='true'
                                    style={{ width: Math.min(100, Math.max(0, core.value || 0)) + '%' }}
                                />
                            </button>
                        ))}
                    </div>
                </section>
            )}
            {metrics.length > 0 && (
                <section className='sensors'>
                    <div className='overview-title'>
                        <h2>Sensor readings</h2>
                        <span>{metrics.length} total</span>
                    </div>
                    <div className='sensor-list'>
                        {groups.map((group) => {
                            const list = metrics.filter((m) => m.group === group)
                            return list.length ? (
                                <SensorGroup
                                    key={group}
                                    group={group}
                                    list={list}
                                    selected={metric?.key}
                                    onPick={(key) => {
                                        setSelected(key)
                                        graph.current?.scrollIntoView({ block: 'nearest' })
                                    }}
                                />
                            ) : null
                        })}
                    </div>
                </section>
            )}
        </>
    )
}
export default function Dashboard() {
    const { data: session, isPending } = useSession(),
        router = useRouter()
    const user = session?.user.id
    const [tree, setTree] = useState<Tree | null>(null),
        [error, setError] = useState(''),
        [selected, setSelected] = useState('')
    const [editor, setEditor] = useState<Editor | null>(null),
        [mobile, setMobile] = useState(false)
    const sequence = useRef(0)
    const storageKey = 'nodestats:selected:' + user
    const refresh = useCallback(async () => {
        const current = ++sequence.current
        const result = await monitor<Tree>('/tree')
        if (current !== sequence.current) return
        setTree(result)
        setError('')
        setSelected((previous) => {
            const wanted = previous || localStorage.getItem(storageKey) || ''
            return result.nodes.some((n) => n.id === wanted) ? wanted : result.nodes[0]?.id || ''
        })
    }, [storageKey])
    useEffect(() => {
        if (!isPending && !user) router.replace('/login')
    }, [isPending, user, router])
    useEffect(() => {
        if (!user) return
        let active = true,
            timer: ReturnType<typeof setTimeout>
        async function run() {
            try {
                await refresh()
            } catch (e) {
                if (active) setError(e instanceof Error ? e.message : 'Could not load nodes.')
            } finally {
                if (active) timer = setTimeout(run, 6000)
            }
        }
        void run()
        return () => {
            active = false
            sequence.current++
            clearTimeout(timer)
        }
    }, [user, refresh])
    function select(id: string) {
        setSelected(id)
        localStorage.setItem(storageKey, id)
        setMobile(false)
    }
    async function moved(path: string, body: unknown) {
        try {
            await monitor(path, 'PATCH', body)
            await refresh()
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Could not move item.')
        }
    }
    function onMove(node: NodeInfo, folderId: string | null, position: number) {
        void moved('/nodes/' + node.id, { folderId, position })
    }
    function onFolderMove(folder: Folder, position: number) {
        void moved('/folders/' + folder.id, { position })
    }
    const node = tree?.nodes.find((n) => n.id === selected)
    const edit = (e: Editor) => {
        setMobile(false)
        setEditor(e)
    }
    if (!user)
        return (
            <div className='loading-pane' role='status'>
                Opening workspace…
            </div>
        )
    return (
        <div className='workspace'>
            <Sidebar
                tree={tree || emptyTree}
                selected={selected}
                onSelect={select}
                onEdit={edit}
                onMove={onMove}
                onFolderMove={onFolderMove}
                mobile={mobile}
                close={() => setMobile(false)}
            />
            <div className='workspace-main'>
                <button className='node-switch outline-btn' onClick={() => setMobile(true)}>
                    <LuPanelLeftOpen />
                    Nodes
                </button>
                {error && (
                    <p className='inline-error' role='alert'>
                        {error} Retrying…
                    </p>
                )}
                {!tree ? (
                    <div className='loading-pane'>Loading nodes…</div>
                ) : node ? (
                    <NodeView
                        key={node.id}
                        node={node}
                        folderName={tree.folders.find((f) => f.id === node.folderId)?.name}
                    />
                ) : (
                    <Empty connect={() => edit({ kind: 'pair' })} />
                )}
            </div>
            {editor && (
                <EditorDialog
                    editor={editor}
                    tree={tree || emptyTree}
                    close={() => setEditor(null)}
                    done={async (id) => {
                        await refresh()
                        if (id) select(id)
                        toast.success(
                            id
                                ? 'Node connected.'
                                : editor.kind === 'folder' && !editor.folder
                                  ? 'Folder created.'
                                  : 'Changes saved.',
                        )
                    }}
                />
            )}
        </div>
    )
}
