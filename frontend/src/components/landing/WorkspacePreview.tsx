'use client'

import { useMemo, useState } from 'react'
import { LuActivity, LuChevronDown, LuClock, LuFolder, LuLaptop, LuMonitor, LuPlus, LuServer } from 'react-icons/lu'
import MetricIcon from '@/components/monitor/MetricIcon'
import { LiveChart, accents, useDemoReadings, useSeries, type DemoNode, type Group } from './demo'
import { usePointerVars } from './motion'

type MetricKey = 'cpu' | 'gpu' | 'memory' | 'power' | 'temperature' | 'network'
type RangeId = '15m' | '1h' | '24h' | '7d' | '30d'

const rangeMeta: Record<RangeId, { label: string; bucket: string; scale: number }> = {
    '15m': { label: '15m', bucket: '2s samples', scale: 1 },
    '1h': { label: '1h', bucket: '2s samples', scale: 0.96 },
    '24h': { label: '24h', bucket: '2s raw', scale: 0.9 },
    '7d': { label: '7d', bucket: '1m peaks', scale: 0.84 },
    '30d': { label: '30d', bucket: '1m peaks', scale: 0.8 },
}

const metricDefs: {
    key: MetricKey
    group: Group
    label: string
    format: (n: DemoNode) => string
    detail: (n: DemoNode) => string
    percent: (n: DemoNode) => number
    seriesLabel: string
    secondaryLabel: string
}[] = [
    {
        key: 'cpu',
        group: 'cpu',
        label: 'CPU',
        format: (n) => (n.online ? `${Math.round(n.cpu)}%` : '—'),
        detail: (n) =>
            n.online ? `${(2.8 + (n.cpu / 100) * 1.6).toFixed(2)} GHz · load ${(n.cpu / 18).toFixed(2)}` : 'Offline',
        percent: (n) => n.cpu,
        seriesLabel: 'Total utilization',
        secondaryLabel: 'P-cores peak',
    },
    {
        key: 'gpu',
        group: 'gpu',
        label: 'GPU',
        format: (n) => (n.online ? `${Math.round(n.gpu)}%` : '—'),
        detail: (n) => (n.online ? (n.gpu > 2 ? '3D & compute active' : 'Idle · 0% encode') : 'Offline'),
        percent: (n) => n.gpu,
        seriesLabel: 'GPU core load',
        secondaryLabel: 'VRAM pressure',
    },
    {
        key: 'memory',
        group: 'memory',
        label: 'Memory',
        format: (n) => (n.online ? `${n.memory.toFixed(1)} GB` : '—'),
        detail: (n) =>
            n.online ? `of ${n.memoryTotal} GB (${Math.round((n.memory / n.memoryTotal) * 100)}%)` : 'Offline',
        percent: (n) => (n.memory / n.memoryTotal) * 100,
        seriesLabel: 'Used memory',
        secondaryLabel: 'Cached & wired',
    },
    {
        key: 'power',
        group: 'power',
        label: 'Power',
        format: (n) => (n.online ? `${Math.round(n.power)} W` : '—'),
        detail: (n) => (n.online ? `Package + rails` : 'Offline'),
        percent: (n) => Math.min(96, (n.power / (n.id === 'gaming' ? 450 : 80)) * 100),
        seriesLabel: 'System package draw',
        secondaryLabel: 'CPU + GPU rails',
    },
    {
        key: 'temperature',
        group: 'temperature',
        label: 'Temp',
        format: (n) => (n.online ? `${Math.round(n.temperature)}°C` : '—'),
        detail: (n) => (n.online ? `Fan ${Math.round(900 + n.temperature * 18)} RPM` : 'Offline'),
        percent: (n) => Math.min(98, n.temperature),
        seriesLabel: 'Die hotspot',
        secondaryLabel: 'Ambient average',
    },
    {
        key: 'network',
        group: 'network',
        label: 'Network',
        format: (n) => (n.online ? `${n.network.toFixed(1)} MB/s` : '—'),
        detail: (n) =>
            n.online ? `↓ ${(n.network * 0.72).toFixed(1)} · ↑ ${(n.network * 0.28).toFixed(1)}` : 'Offline',
        percent: (n) => Math.min(95, n.network),
        seriesLabel: 'Throughput Rx',
        secondaryLabel: 'Throughput Tx',
    },
]

function nodeIcon(id: string) {
    if (id === 'studio') return <LuLaptop aria-hidden='true' />
    if (id === 'gaming') return <LuMonitor aria-hidden='true' />
    return <LuServer aria-hidden='true' />
}

export default function WorkspacePreview({ tick }: { tick: number }) {
    const nodes = useDemoReadings(tick)
    const [selectedId, setSelectedId] = useState<string>('studio')
    const [activeMetric, setActiveMetric] = useState<MetricKey>('cpu')
    const [range, setRange] = useState<RangeId>('15m')
    const [sensorsOpen, setSensorsOpen] = useState(true)
    const frameRef = usePointerVars<HTMLDivElement>(4)

    const node = nodes.find((item) => item.id === selectedId) ?? nodes[0]!
    const metric = metricDefs.find((item) => item.key === activeMetric) ?? metricDefs[0]!
    const accent = accents[metric.group]
    const secondaryAccent =
        metric.key === 'cpu' ? accents.temperature : metric.key === 'gpu' ? accents.power : accents.network

    const primaryVal = node.online ? metric.percent(node) * rangeMeta[range].scale : 0
    const secondaryVal = node.online ? Math.min(96, Math.max(4, primaryVal * 0.76 + 8)) : 0
    const series = useSeries(tick, [primaryVal, secondaryVal], selectedId.length * 13 + activeMetric.length * 7)

    const stats = useMemo(() => {
        const values = series[0] ?? []
        if (!node.online || values.length === 0) return { min: '—', avg: '—', peak: '—' }
        const min = Math.min(...values)
        const max = Math.max(...values)
        const avg = values.reduce((sum, item) => sum + item, 0) / values.length
        const unit =
            activeMetric === 'temperature'
                ? '°C'
                : activeMetric === 'power'
                  ? ' W'
                  : activeMetric === 'network'
                    ? ' MB/s'
                    : '%'
        const scale = activeMetric === 'power' ? (node.id === 'gaming' ? 4.5 : 0.8) : 1
        return {
            min: `${Math.round(min * scale)}${unit}`,
            avg: `${Math.round(avg * scale)}${unit}`,
            peak: `${Math.round(max * scale)}${unit}`,
        }
    }, [series, node.online, node.id, activeMetric])

    const directNodes = nodes.filter((item) => !item.folder)
    const folderNodes = nodes.filter((item) => item.folder === 'Homelab')
    const onlineCount = nodes.filter((item) => item.online).length

    return (
        <div className='lp-stage-wrap' data-reveal=''>
            <div className='lp-stage-glow' aria-hidden='true' />
            <div ref={frameRef} className='lp-window lp-spotlight'>
                <div className='lp-window-chrome'>
                    <div className='lp-window-dots' aria-hidden='true'>
                        <span />
                        <span />
                        <span />
                    </div>
                    <div className='lp-window-url'>
                        <i className='lp-dot-live' aria-hidden='true' />
                        <span>nodestats.hu/user/alex</span>
                    </div>
                    <div className='lp-window-hint'>Interactive preview · click any node or tile</div>
                </div>

                <div className='lp-app-grid'>
                    <aside className='lp-app-side' aria-label='Demo fleet sidebar'>
                        <div className='lp-side-top'>
                            <span className='lp-side-title'>Nodes</span>
                            <span className='count'>{nodes.length}</span>
                            <span className='lp-side-plus' aria-hidden='true'>
                                <LuPlus />
                            </span>
                        </div>

                        <div className='lp-side-list'>
                            {directNodes.map((item) => (
                                <button
                                    key={item.id}
                                    type='button'
                                    className={`lp-side-node ${item.id === node.id ? 'is-selected' : ''}`}
                                    onClick={() => setSelectedId(item.id)}
                                >
                                    {nodeIcon(item.id)}
                                    <span className='lp-side-node-copy'>
                                        <strong>{item.name}</strong>
                                        <small>
                                            {item.online
                                                ? `CPU ${Math.round(item.cpu)}% · ${Math.round(item.temperature)}°C`
                                                : 'Offline'}
                                        </small>
                                    </span>
                                    <i
                                        className={`status-dot ${item.online ? 'online lp-dot-pulse' : ''}`}
                                        aria-hidden='true'
                                    />
                                </button>
                            ))}

                            <div className='lp-side-folder'>
                                <LuChevronDown aria-hidden='true' />
                                <LuFolder aria-hidden='true' />
                                <span>Homelab</span>
                                <span className='count'>{folderNodes.length}</span>
                            </div>

                            <div className='lp-side-folder-items'>
                                {folderNodes.map((item) => (
                                    <button
                                        key={item.id}
                                        type='button'
                                        className={`lp-side-node ${item.id === node.id ? 'is-selected' : ''}`}
                                        onClick={() => setSelectedId(item.id)}
                                    >
                                        {nodeIcon(item.id)}
                                        <span className='lp-side-node-copy'>
                                            <strong>{item.name}</strong>
                                            <small>
                                                {item.online
                                                    ? `CPU ${Math.round(item.cpu)}% · ${Math.round(item.power)}W`
                                                    : 'Last seen 14m ago'}
                                            </small>
                                        </span>
                                        <i
                                            className={`status-dot ${item.online ? 'online lp-dot-pulse' : ''}`}
                                            aria-hidden='true'
                                        />
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className='lp-side-footer'>
                            <i className='status-dot online lp-dot-pulse' aria-hidden='true' />
                            <span>
                                {onlineCount}/{nodes.length} online
                            </span>
                            <span className='lp-mono-pill'>2s</span>
                        </div>
                    </aside>

                    <div className='lp-app-main'>
                        <div className='lp-app-head'>
                            <div>
                                <div className='lp-app-crumb'>
                                    {node.folder ? `${node.folder} / ${node.name}` : `Workspace / ${node.name}`}
                                </div>
                                <h3>{node.name}</h3>
                                <div className='lp-app-meta'>
                                    {node.meta.map((entry) => (
                                        <span key={entry}>{entry}</span>
                                    ))}
                                </div>
                            </div>
                            <div className={`live-state ${node.online ? 'online' : ''}`}>
                                <i
                                    className={`status-dot ${node.online ? 'online lp-dot-pulse' : ''}`}
                                    aria-hidden='true'
                                />
                                {node.online ? 'Live · 2s' : 'Offline'}
                            </div>
                        </div>

                        <div className='lp-metric-grid'>
                            {metricDefs.map((item) => {
                                const selected = item.key === activeMetric
                                return (
                                    <button
                                        key={item.key}
                                        type='button'
                                        className={`lp-metric-tile ${selected ? 'is-active' : ''}`}
                                        style={{ ['--tile-accent' as string]: accents[item.group] }}
                                        onClick={() => setActiveMetric(item.key)}
                                    >
                                        <div className='tile-head'>
                                            <MetricIcon group={item.group} compact />
                                            <span>{item.label}</span>
                                        </div>
                                        <b key={`${item.key}-${tick % 2}`}>{item.format(node)}</b>
                                        <span className='tile-detail'>{item.detail(node)}</span>
                                    </button>
                                )
                            })}
                        </div>

                        <div className='lp-plot-panel'>
                            <div className='lp-plot-top'>
                                <div>
                                    <div className='plot-kicker'>
                                        <span className='trace-mark' style={{ background: accent }} />
                                        <span>{metric.seriesLabel}</span>
                                        <span
                                            className='trace-mark lp-trace-second'
                                            style={{ background: secondaryAccent }}
                                        />
                                        <span>{metric.secondaryLabel}</span>
                                    </div>
                                    <h4>
                                        {metric.label} · {metric.format(node)}
                                    </h4>
                                </div>
                                <div className='lp-range-tabs' role='tablist' aria-label='Time range'>
                                    {(Object.keys(rangeMeta) as RangeId[]).map((id) => (
                                        <button
                                            key={id}
                                            type='button'
                                            role='tab'
                                            aria-selected={range === id}
                                            className={range === id ? 'is-active' : ''}
                                            onClick={() => setRange(id)}
                                        >
                                            {rangeMeta[id].label}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className='lp-plot-body'>
                                <LiveChart
                                    series={series}
                                    colors={[accent, secondaryAccent]}
                                    tick={tick}
                                    height={162}
                                />
                            </div>

                            <div className='plot-foot lp-plot-foot'>
                                <span>
                                    min <b>{stats.min}</b>
                                </span>
                                <span>
                                    avg <b>{stats.avg}</b>
                                </span>
                                <span>
                                    peak <b>{stats.peak}</b>
                                </span>
                                <span className='bucket'>
                                    <LuClock aria-hidden='true' />
                                    {rangeMeta[range].bucket}
                                </span>
                            </div>
                        </div>

                        <div className='lp-sensor-drawer'>
                            <button
                                type='button'
                                className='lp-sensor-drawer-head'
                                onClick={() => setSensorsOpen((open) => !open)}
                                aria-expanded={sensorsOpen}
                            >
                                <LuActivity aria-hidden='true' />
                                <span>Live sensor readings</span>
                                <span className='lp-sensor-count'>4 groups active</span>
                                <LuChevronDown className={sensorsOpen ? 'lp-rot-open' : ''} aria-hidden='true' />
                            </button>
                            {sensorsOpen && (
                                <div className='lp-sensor-rows'>
                                    <div className='lp-sensor-row'>
                                        <MetricIcon group='cpu' compact />
                                        <span>Performance cores</span>
                                        <b>{node.online ? `${Math.round(node.cpu)}%` : '—'}</b>
                                    </div>
                                    <div className='lp-sensor-row'>
                                        <MetricIcon group='temperature' compact />
                                        <span>Package thermal</span>
                                        <b>{node.online ? `${Math.round(node.temperature)}°C` : '—'}</b>
                                    </div>
                                    <div className='lp-sensor-row'>
                                        <MetricIcon group='power' compact />
                                        <span>Total package draw</span>
                                        <b>{node.online ? `${Math.round(node.power)} W` : '—'}</b>
                                    </div>
                                    <div className='lp-sensor-row'>
                                        <MetricIcon group='storage' compact />
                                        <span>NVMe throughput</span>
                                        <b>{node.online ? `${(140 + (tick % 9) * 18).toFixed(0)} MB/s` : '—'}</b>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    )
}
