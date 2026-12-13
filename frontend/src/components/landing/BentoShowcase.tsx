'use client'

import { useState, type ReactNode } from 'react'
import {
    LuBell,
    LuBox,
    LuChevronRight,
    LuCpu,
    LuFlame,
    LuGauge,
    LuLayers,
    LuRefreshCw,
    LuShieldCheck,
    LuTimer,
} from 'react-icons/lu'
import MetricIcon from '@/components/monitor/MetricIcon'
import { LiveChart, accents, chartHistoryPoints } from './demo'
import { usePointerVars } from './motion'

function SpotlightCard({ className, delay, children }: { className?: string; delay?: number; children: ReactNode }) {
    const ref = usePointerVars<HTMLElement>()
    return (
        <article
            ref={ref}
            className={`lp-card lp-spotlight ${className ?? ''}`}
            data-reveal=''
            style={delay ? { ['--lp-delay' as string]: `${delay}ms` } : undefined}
        >
            {children}
        </article>
    )
}

const hudCorners = ['top-left', 'top-right', 'bottom-right'] as const

const workloadList = [
    { name: 'postgres-17', role: 'Docker Compose', baseCpu: 14, mem: '1.8 GB' },
    { name: 'redis-cache', role: 'Docker Compose', baseCpu: 4, mem: '310 MB' },
    { name: 'caddy-proxy', role: 'Docker Compose', baseCpu: 2, mem: '94 MB' },
    { name: 'ingest-worker', role: 'Kubernetes Pod', baseCpu: 26, mem: '640 MB' },
]

const alertItems = [
    {
        id: 'gpu',
        tone: 'warn',
        node: 'Gaming PC',
        title: 'GPU temperature crossed 82°C',
        meta: 'just now · Thermal alert',
    },
    {
        id: 'offline',
        tone: 'crit',
        node: 'k3s-worker-2',
        title: 'Node stopped reporting',
        meta: '2m ago · Offline watch',
    },
    {
        id: 'online',
        tone: 'ok',
        node: 'Studio Mac',
        title: 'Collector reconnected',
        meta: '6m ago · Live 2s',
    },
]

const processList = [
    { name: 'rustc --release', pid: '4821', cpu: 64, mem: '2.4 GB' },
    { name: 'dockerd', pid: '1104', cpu: 18, mem: '910 MB' },
    { name: 'postgres: writer', pid: '2918', cpu: 11, mem: '1.6 GB' },
    { name: 'nodestats-agent', pid: '742', cpu: 0.2, mem: '9.4 MB', highlight: true },
]

// A sample history with idle stretches, bursts, and sustained load.
const historyTraces = [
    [
        28, 29, 27, 31, 30, 34, 48, 77, 59, 43, 41, 46, 44, 49, 61, 58, 64, 62, 65, 53, 38, 35, 33, 37,
        31, 26, 28, 21, 22, 24, 23, 28, 35, 32, 54, 46, 71, 83, 74, 59, 61, 49, 43, 45, 37, 39, 32, 34,
        27, 24, 25, 30, 36, 34, 38, 48, 44, 42, 33, 35, 30, 27, 29, 27,
    ],
    [
        19, 20, 20, 18, 19, 22, 25, 33, 37, 35, 31, 29, 30, 32, 36, 38, 39, 42, 40, 37, 34, 29, 28, 26,
        25, 22, 23, 20, 18, 19, 19, 20, 24, 26, 29, 29, 35, 46, 48, 44, 40, 34, 32, 35, 34, 31, 27, 25,
        26, 23, 22, 22, 25, 24, 27, 31, 33, 30, 29, 25, 24, 23, 22, 20,
    ],
]

export default function BentoShowcase({ tick }: { tick: number }) {
    const [hudCorner, setHudCorner] = useState<(typeof hudCorners)[number]>('top-right')
    const [restarting, setRestarting] = useState<string | null>(null)
    const fps = 138 + ((tick * 7) % 14) - 6
    const hudCpu = 42 + ((tick * 5) % 13)
    const hudGpu = 84 + ((tick * 3) % 9)
    const hudTemp = 69 + (tick % 4)

    const zoomSeries = historyTraces.map((trace) =>
        Array.from({ length: chartHistoryPoints + 1 }, (_, index) => trace[(tick + index) % trace.length]!),
    )
    const activeAlertIndex = tick % alertItems.length

    function triggerRestart(name: string) {
        setRestarting(name)
        window.setTimeout(() => setRestarting((current) => (current === name ? null : current)), 1100)
    }

    return (
        <section id='features' className='lp-section'>
            <div className='lp-section-head' data-reveal=''>
                <span className='lp-kicker'>Built for every screen you watch</span>
                <h2>One telemetry language across web, desktop, and containers.</h2>
                <p>
                    The same crisp dark workspace runs in your browser, lives in your macOS, Windows, and Linux system
                    tray, and floats over fullscreen apps when you need live numbers at a glance.
                </p>
            </div>

            <div className='lp-bento'>
                {/* Card 1: Desktop App & Performance Monitor HUD */}
                <SpotlightCard className='lp-card-wide' delay={40}>
                    <div className='lp-card-head'>
                        <span className='lp-badge-icon' style={{ color: accents.gpu }}>
                            <LuGauge aria-hidden='true' />
                        </span>
                        <div>
                            <h3>Desktop app &amp; Performance Monitor HUD</h3>
                            <p>
                                Native menu-bar &amp; tray popover plus an always-on-top overlay with FPS, CPU, GPU,
                                thermals, power, and custom corner placement.
                            </p>
                        </div>
                    </div>

                    <div className='lp-hud-stage'>
                        <div className='lp-hud-toolbar'>
                            <span className='lp-mono-label'>Overlay position</span>
                            <div className='lp-chip-group'>
                                {hudCorners.map((corner) => (
                                    <button
                                        key={corner}
                                        type='button'
                                        className={hudCorner === corner ? 'is-active' : ''}
                                        onClick={() => setHudCorner(corner)}
                                    >
                                        {corner.replace('-', ' ')}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className={`lp-hud-canvas pos-${hudCorner}`}>
                            <div className='lp-hud-backdrop' aria-hidden='true'>
                                <span />
                                <span />
                                <span />
                            </div>
                            <div className='lp-hud-pill'>
                                <div className='lp-hud-row'>
                                    <span style={{ color: accents.gpu }}>FPS</span>
                                    <b>{fps}</b>
                                    <i className='lp-bar'>
                                        <em
                                            style={{
                                                width: `${Math.min(100, (fps / 165) * 100)}%`,
                                                background: accents.gpu,
                                            }}
                                        />
                                    </i>
                                </div>
                                <div className='lp-hud-row'>
                                    <span style={{ color: accents.cpu }}>CPU</span>
                                    <b>{hudCpu}%</b>
                                    <i className='lp-bar'>
                                        <em style={{ width: `${hudCpu}%`, background: accents.cpu }} />
                                    </i>
                                </div>
                                <div className='lp-hud-row'>
                                    <span style={{ color: accents.memory }}>GPU</span>
                                    <b>{hudGpu}%</b>
                                    <i className='lp-bar'>
                                        <em style={{ width: `${hudGpu}%`, background: accents.memory }} />
                                    </i>
                                </div>
                                <div className='lp-hud-row'>
                                    <span style={{ color: accents.temperature }}>TMP</span>
                                    <b>{hudTemp}°C</b>
                                    <i className='lp-bar'>
                                        <em style={{ width: `${hudTemp}%`, background: accents.temperature }} />
                                    </i>
                                </div>
                            </div>
                        </div>
                    </div>
                </SpotlightCard>

                {/* Card 2: Docker & Kubernetes Workloads */}
                <SpotlightCard delay={110}>
                    <div className='lp-card-head'>
                        <span className='lp-badge-icon' style={{ color: accents.network }}>
                            <LuLayers aria-hidden='true' />
                        </span>
                        <div>
                            <h3>Docker &amp; Kubernetes workloads</h3>
                            <p>
                                Inspect containers and pods nested directly beneath their host node, with opt-in remote
                                start, stop, and restart controls.
                            </p>
                        </div>
                    </div>

                    <div className='lp-workloads'>
                        <div className='lp-workload-host'>
                            <LuBox aria-hidden='true' />
                            <span>homelab-01</span>
                            <small>4 running</small>
                        </div>
                        {workloadList.map((item, idx) => {
                            const cpu = Math.max(1, item.baseCpu + (((tick + idx * 3) % 7) - 3))
                            const spinning = restarting === item.name
                            return (
                                <div key={item.name} className='lp-workload-row'>
                                    <i className='status-dot online lp-dot-pulse' aria-hidden='true' />
                                    <div className='lp-workload-meta'>
                                        <strong>{item.name}</strong>
                                        <small>{item.role}</small>
                                    </div>
                                    <div className='lp-workload-stat'>
                                        <span>{cpu}%</span>
                                        <small>{item.mem}</small>
                                    </div>
                                    <button
                                        type='button'
                                        className={`lp-mini-action ${spinning ? 'is-spinning' : ''}`}
                                        onClick={() => triggerRestart(item.name)}
                                        aria-label={`Simulate restart ${item.name}`}
                                        title='Restart workload'
                                    >
                                        <LuRefreshCw aria-hidden='true' />
                                    </button>
                                </div>
                            )
                        })}
                    </div>
                </SpotlightCard>

                {/* Card 3: 30-Day History & Drag-to-Zoom */}
                <SpotlightCard delay={160}>
                    <div className='lp-card-head'>
                        <span className='lp-badge-icon' style={{ color: accents.cpu }}>
                            <LuTimer aria-hidden='true' />
                        </span>
                        <div>
                            <h3>30-day history &amp; peak zoom</h3>
                            <p>
                                Every 2-second sample is kept for 24 hours, with minute averages and peaks retained for
                                30 days. Drag across any chart to zoom in.
                            </p>
                        </div>
                    </div>

                    <div className='lp-zoom-demo'>
                        <LiveChart
                            series={zoomSeries}
                            colors={[accents.cpu, accents.memory]}
                            tick={tick}
                            height={110}
                            grid={false}
                        />
                        <div className='lp-zoom-window' aria-hidden='true'>
                            <span>14:12 — 14:18</span>
                        </div>
                    </div>
                    <div className='lp-mini-legend'>
                        <span>
                            <i style={{ background: accents.cpu }} /> 2s raw (24h)
                        </span>
                        <span>
                            <i style={{ background: accents.memory }} /> 1m peaks (30d)
                        </span>
                    </div>
                </SpotlightCard>

                {/* Card 4: Proactive Alerts */}
                <SpotlightCard delay={210}>
                    <div className='lp-card-head'>
                        <span className='lp-badge-icon' style={{ color: accents.temperature }}>
                            <LuBell aria-hidden='true' />
                        </span>
                        <div>
                            <h3>Offline &amp; overload alerts</h3>
                            <p>
                                Native OS notifications and browser alerts fire the moment a machine drops off or
                                crosses your custom utilization threshold.
                            </p>
                        </div>
                    </div>

                    <div className='lp-alert-stack'>
                        {alertItems.map((alert, idx) => (
                            <div
                                key={alert.id}
                                className={`lp-alert-item tone-${alert.tone} ${idx === activeAlertIndex ? 'is-highlighted' : ''}`}
                            >
                                <span className='lp-alert-icon' aria-hidden='true'>
                                    {alert.tone === 'warn' ? (
                                        <LuFlame />
                                    ) : alert.tone === 'ok' ? (
                                        <LuShieldCheck />
                                    ) : (
                                        <LuBell />
                                    )}
                                </span>
                                <div>
                                    <strong>
                                        {alert.node} · {alert.title}
                                    </strong>
                                    <small>{alert.meta}</small>
                                </div>
                                <LuChevronRight className='lp-alert-arrow' aria-hidden='true' />
                            </div>
                        ))}
                    </div>
                </SpotlightCard>

                {/* Card 5: Remote Task Manager */}
                <SpotlightCard delay={260}>
                    <div className='lp-card-head'>
                        <span className='lp-badge-icon' style={{ color: accents.storage }}>
                            <LuCpu aria-hidden='true' />
                        </span>
                        <div>
                            <h3>Remote Task Manager</h3>
                            <p>
                                See top processes sorted by CPU or memory from anywhere, and opt in to force-quit
                                runaway jobs with a single confirmation.
                            </p>
                        </div>
                    </div>

                    <div className='lp-proc-table'>
                        {processList.map((proc, idx) => {
                            const liveCpu = proc.highlight
                                ? proc.cpu
                                : Math.max(2, Math.round(proc.cpu + (((tick * 3 + idx * 5) % 9) - 4)))
                            return (
                                <div key={proc.name} className={`lp-proc-row ${proc.highlight ? 'is-agent' : ''}`}>
                                    <span className='lp-proc-name'>
                                        {proc.name}
                                        <small>#{proc.pid}</small>
                                    </span>
                                    <div className='lp-proc-bar'>
                                        <em
                                            style={{
                                                width: `${Math.min(100, Math.max(4, liveCpu))}%`,
                                                background: proc.highlight ? accents.storage : accents.cpu,
                                            }}
                                        />
                                    </div>
                                    <span className='lp-proc-val'>{liveCpu}%</span>
                                    <span className='lp-proc-mem'>{proc.mem}</span>
                                </div>
                            )
                        })}
                    </div>
                </SpotlightCard>

                {/* Card 6: Built in Rust, Private by Default */}
                <SpotlightCard delay={310}>
                    <div className='lp-card-head'>
                        <span className='lp-badge-icon' style={{ color: accents.power }}>
                            <MetricIcon group='system' compact />
                        </span>
                        <div>
                            <h3>Tiny Rust agent, private account</h3>
                            <p>
                                One lightweight native binary reads OS sensors directly, pairs via a short approval
                                code, and streams only to your private workspace.
                            </p>
                        </div>
                    </div>

                    <div className='lp-footprint-grid'>
                        <div className='lp-footprint-pill'>
                            <small>Agent RAM</small>
                            <b>&lt; 10 MB</b>
                        </div>
                        <div className='lp-footprint-pill'>
                            <small>CPU overhead</small>
                            <b>0.2%</b>
                        </div>
                        <div className='lp-footprint-pill'>
                            <small>Auth model</small>
                            <b>Per-node key</b>
                        </div>
                        <div className='lp-footprint-pill'>
                            <small>Grouping</small>
                            <b>Drag folders</b>
                        </div>
                    </div>
                </SpotlightCard>
            </div>
        </section>
    )
}
