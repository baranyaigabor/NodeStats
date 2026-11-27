'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { FaApple, FaLinux, FaWindows } from 'react-icons/fa'
import { SiDocker, SiKubernetes } from 'react-icons/si'
import {
    LuArrowRight,
    LuArrowUpRight,
    LuDownload,
    LuGlobe,
    LuLaptop,
    LuLock,
    LuTerminal,
    LuUserRound,
} from 'react-icons/lu'
import MetricIcon from '@/components/monitor/MetricIcon'
import { workspaceHref } from '@/lib/auth-redirect'
import { siteName, siteUrl } from '@/lib/constants'
import { useSession } from '@/lib/use-session'
import BentoShowcase from './BentoShowcase'
import InstallFlow from './InstallFlow'
import WorkspacePreview from './WorkspacePreview'
import { accents, type Group } from './demo'
import { useCountUp, useInView, usePointerVars, useReveal, useTicker } from './motion'
import './landing.css'

function BrandMark({ size = 30 }: { size?: number }) {
    return (
        <svg
            className='lp-brand-mark'
            xmlns='http://www.w3.org/2000/svg'
            viewBox='0 0 64 64'
            width={size}
            height={size}
            aria-hidden='true'
        >
            <rect width='64' height='64' rx='12' fill='#ff783d' />
            <g fill='#1c1715'>
                <rect className='lp-eq lp-eq-1' x='12' y='37' width='6' height='10' rx='1.5' />
                <rect className='lp-eq lp-eq-2' x='20.5' y='20' width='6' height='27' rx='1.5' />
                <rect className='lp-eq lp-eq-3' x='29' y='34' width='6' height='13' rx='1.5' />
                <rect className='lp-eq lp-eq-4' x='37.5' y='15' width='6' height='32' rx='1.5' />
                <rect className='lp-eq lp-eq-5' x='46' y='31' width='6' height='16' rx='1.5' />
            </g>
        </svg>
    )
}

const marqueeSensors: { group: Group; label: string; sample: (t: number) => string; sub: string }[] = [
    { group: 'cpu', label: 'CPU', sample: (t) => `${32 + ((t * 5) % 19)}%`, sub: 'Per-core & package load' },
    { group: 'gpu', label: 'GPU', sample: (t) => `${64 + ((t * 7) % 24)}%`, sub: '3D, compute & VRAM' },
    {
        group: 'memory',
        label: 'Memory',
        sample: (t) => `${(41.2 + ((t % 5) - 2) * 0.3).toFixed(1)} GB`,
        sub: 'Active, wired & swap',
    },
    { group: 'power', label: 'Power', sample: (t) => `${36 + ((t * 3) % 11)} W`, sub: 'Package & rail draw' },
    { group: 'temperature', label: 'Temperature', sample: (t) => `${56 + (t % 7)}°C`, sub: 'Die hotspot & fans' },
    { group: 'storage', label: 'Storage', sample: (t) => `${180 + ((t * 17) % 140)} MB/s`, sub: 'NVMe & disk I/O' },
    {
        group: 'network',
        label: 'Network',
        sample: (t) => `${(24.5 + ((t * 4) % 18)).toFixed(1)} MB/s`,
        sub: 'Rx / Tx interfaces',
    },
    { group: 'system', label: 'System', sample: () => '99.98%', sub: 'Uptime, load & processes' },
]

function StatCounter({
    target,
    suffix,
    label,
    detail,
    start,
}: {
    target: number
    suffix: string
    label: string
    detail: string
    start: boolean
}) {
    const value = useCountUp(target, start, 1300)
    return (
        <div className='lp-stat-box'>
            <div className='lp-stat-num'>
                {Math.round(value)}
                <span>{suffix}</span>
            </div>
            <strong>{label}</strong>
            <small>{detail}</small>
        </div>
    )
}

const platformCards = [
    {
        title: 'Web Dashboard',
        tag: 'nodestats.hu',
        desc: 'Open your private /user session from any browser. Drag folders, inspect live timelines, and jump between machines instantly.',
        Icon: LuGlobe,
        color: accents.cpu,
        badges: ['Private session', 'Live charts', 'Browser alerts'],
    },
    {
        title: 'Desktop App',
        tag: 'macOS · Windows · Linux',
        desc: 'Lives quietly in your menu bar or system tray with instant live readings, native OS alerts, auto-updates, and the Performance Monitor HUD.',
        Icon: LuLaptop,
        color: accents.gpu,
        badges: ['Tray panel', 'FPS & HUD overlay', 'Local collector'],
    },
    {
        title: 'Rust Agent CLI',
        tag: 'Single binary',
        desc: 'Lightweight native collector built in Rust for servers, workstations, and mini PCs. Pairs in seconds and runs cleanly in the background.',
        Icon: LuTerminal,
        color: accents.storage,
        badges: ['< 10 MB RAM', 'Task manager', 'Systemd / Launchd'],
    },
    {
        title: 'Containers & Clusters',
        tag: 'Docker · Kubernetes',
        desc: 'Monitor Docker Compose stacks and Kubernetes deployments right underneath their host node with persistent pairing credentials.',
        Icon: SiDocker,
        color: accents.network,
        badges: ['Docker Compose', 'K8s manifest', 'Remote controls'],
    },
]

export default function Landing() {
    const rootRef = useRef<HTMLDivElement>(null)
    const ctaRef = usePointerVars<HTMLElement>()
    const [statsRef, statsInView] = useInView<HTMLDivElement>(0.25)
    const [progress, setProgress] = useState(0)
    const tick = useTicker(1350)
    const { data: session, isPending } = useSession()

    useReveal(rootRef)

    useEffect(() => {
        let frame = 0
        const update = () => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                const max = document.documentElement.scrollHeight - window.innerHeight
                setProgress(max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0)
            })
        }
        update()
        window.addEventListener('scroll', update, { passive: true })
        window.addEventListener('resize', update, { passive: true })
        return () => {
            cancelAnimationFrame(frame)
            window.removeEventListener('scroll', update)
            window.removeEventListener('resize', update)
        }
    }, [])

    const signedIn = !isPending && Boolean(session?.user)
    const userWorkspace = workspaceHref(session?.user.id)
    const hostLabel = (() => {
        try {
            return new URL(siteUrl).host
        } catch {
            return 'nodestats.hu'
        }
    })()

    return (
        <div ref={rootRef} className='lp-root'>
            <header className='mast lp-mast'>
                <Link className='wordmark lp-wordmark' href='/' aria-label={`${siteName} home`}>
                    <BrandMark size={30} />
                    <span>{siteName}</span>
                </Link>

                <nav className='lp-nav-links' aria-label='Landing sections'>
                    <a href='#features'>Features</a>
                    <a href='#setup'>Setup</a>
                    <a href='#platforms'>Platforms</a>
                </nav>

                <div className='lp-nav-actions'>
                    {signedIn ? (
                        <>
                            <Link className='nav-account lp-hide-sm' href='/downloads'>
                                <LuDownload aria-hidden='true' />
                                <span>Download</span>
                            </Link>
                            <Link className='nav-account lp-hide-xs' href='/profile'>
                                <LuUserRound aria-hidden='true' />
                                <span>Profile</span>
                            </Link>
                            <Link className='lp-btn-primary lp-btn-sm' href={userWorkspace}>
                                <span>Workspace</span>
                                <LuArrowUpRight aria-hidden='true' />
                            </Link>
                        </>
                    ) : (
                        <>
                            <Link className='nav-account' href='/login'>
                                <span>Log in</span>
                            </Link>
                            <Link className='lp-btn-primary lp-btn-sm' href='/register'>
                                <span>Get started</span>
                                <LuArrowRight aria-hidden='true' />
                            </Link>
                        </>
                    )}
                </div>

                <div className='lp-progress-track' aria-hidden='true'>
                    <div className='lp-progress-bar' style={{ transform: `scaleX(${progress})` }} />
                </div>
            </header>

            <main className='lp-main'>
                {/* Hero */}
                <section className='lp-hero'>
                    <div className='lp-hero-copy'>
                        <div className='lp-eyebrow lp-enter' style={{ ['--lp-step-i' as string]: 0 }}>
                            <span className='lp-radar' aria-hidden='true'>
                                <i />
                            </span>
                            <span>2-second telemetry · Rust agent · Private fleet</span>
                        </div>

                        <h1 className='lp-hero-title lp-enter' style={{ ['--lp-step-i' as string]: 1 }}>
                            Every machine you own,
                            <span className='lp-title-accent'> pulsing in real time.</span>
                        </h1>

                        <p className='lp-hero-lead lp-enter' style={{ ['--lp-step-i' as string]: 2 }}>
                            NodeStats unites your Mac, gaming rig, Linux servers, Docker stacks, and Kubernetes pods
                            into one fast, dark hardware workspace — on the web, in your menu bar, and right over your
                            games.
                        </p>

                        <div className='lp-hero-cta lp-enter' style={{ ['--lp-step-i' as string]: 3 }}>
                            {signedIn ? (
                                <>
                                    <Link className='lp-btn-primary' href={userWorkspace}>
                                        <span>Open your workspace</span>
                                        <LuArrowRight aria-hidden='true' />
                                    </Link>
                                    <Link className='lp-btn-ghost' href='/downloads'>
                                        <LuDownload aria-hidden='true' />
                                        <span>Download apps &amp; agent</span>
                                    </Link>
                                </>
                            ) : (
                                <>
                                    <Link className='lp-btn-primary' href='/register'>
                                        <span>Start monitoring free</span>
                                        <LuArrowRight aria-hidden='true' />
                                    </Link>
                                    <Link className='lp-btn-ghost' href='/login'>
                                        <LuLock aria-hidden='true' />
                                        <span>Log in to your fleet</span>
                                    </Link>
                                </>
                            )}
                        </div>

                        <div className='lp-hero-trust lp-enter' style={{ ['--lp-step-i' as string]: 4 }}>
                            <span>
                                <FaApple aria-hidden='true' /> macOS
                            </span>
                            <span>
                                <FaWindows aria-hidden='true' /> Windows
                            </span>
                            <span>
                                <FaLinux aria-hidden='true' /> Linux
                            </span>
                            <span>
                                <SiDocker aria-hidden='true' /> Docker
                            </span>
                            <span>
                                <SiKubernetes aria-hidden='true' /> Kubernetes
                            </span>
                        </div>
                    </div>

                    <WorkspacePreview tick={tick} />
                </section>

                {/* Infinite Live Sensor Marquee */}
                <section className='lp-marquee-section' aria-label='Supported hardware sensor groups'>
                    <div className='lp-marquee-fade lp-fade-left' aria-hidden='true' />
                    <div className='lp-marquee-fade lp-fade-right' aria-hidden='true' />
                    <div className='lp-marquee-track'>
                        {[0, 1].map((dup) => (
                            <div key={dup} className='lp-marquee-row' aria-hidden={dup === 1}>
                                {marqueeSensors.map((sensor) => (
                                    <div
                                        key={`${dup}-${sensor.group}`}
                                        className='lp-sensor-chip'
                                        style={{ ['--chip-accent' as string]: accents[sensor.group] }}
                                    >
                                        <MetricIcon group={sensor.group} compact />
                                        <div className='lp-sensor-chip-text'>
                                            <strong>{sensor.label}</strong>
                                            <small>{sensor.sub}</small>
                                        </div>
                                        <span className='lp-sensor-chip-val'>{sensor.sample(tick)}</span>
                                    </div>
                                ))}
                            </div>
                        ))}
                    </div>
                </section>

                {/* Feature Bento Grid */}
                <BentoShowcase tick={tick} />

                {/* Interactive Onboarding Flow */}
                <InstallFlow tick={tick} />

                {/* Architecture Count-Up Numbers */}
                <section className='lp-section lp-stats-section' ref={statsRef}>
                    <div className='lp-stats-grid' data-reveal=''>
                        <StatCounter
                            target={2}
                            suffix='s'
                            label='Live sample cadence'
                            detail='Crisp sub-minute spikes without agent bloat'
                            start={statsInView}
                        />
                        <StatCounter
                            target={24}
                            suffix='h'
                            label='Full-resolution buffer'
                            detail='Every raw 2-second reading kept searchable'
                            start={statsInView}
                        />
                        <StatCounter
                            target={30}
                            suffix='d'
                            label='Minute peak history'
                            detail='Long-range averages and peaks for every sensor'
                            start={statsInView}
                        />
                        <StatCounter
                            target={8}
                            suffix=''
                            label='Hardware sensor domains'
                            detail='CPU, GPU, RAM, Power, Temp, Storage, Net, System'
                            start={statsInView}
                        />
                    </div>
                </section>

                {/* Cross-Platform Grid */}
                <section id='platforms' className='lp-section'>
                    <div className='lp-section-head' data-reveal=''>
                        <span className='lp-kicker'>Native everywhere</span>
                        <h2>Same speed on your desk, in your pocket, or in a rack.</h2>
                        <p>
                            Pair as many machines as you run. Your local desktop app works even offline, and syncs
                            seamlessly to your private account when you sign in.
                        </p>
                    </div>

                    <div className='lp-platform-grid'>
                        {platformCards.map(({ title, tag, desc, Icon, color, badges }, index) => (
                            <article
                                key={title}
                                className='lp-platform-card'
                                data-reveal=''
                                style={{
                                    ['--lp-delay' as string]: `${index * 70}ms`,
                                    ['--plat-accent' as string]: color,
                                }}
                            >
                                <div className='lp-platform-top'>
                                    <span className='lp-platform-icon'>
                                        <Icon aria-hidden='true' />
                                    </span>
                                    <span className='lp-platform-tag'>{tag}</span>
                                </div>
                                <h3>{title}</h3>
                                <p>{desc}</p>
                                <div className='lp-platform-badges'>
                                    {badges.map((badge) => (
                                        <span key={badge}>{badge}</span>
                                    ))}
                                </div>
                            </article>
                        ))}
                    </div>
                </section>

                {/* Final CTA */}
                <section className='lp-section lp-cta-section'>
                    <section ref={ctaRef} className='lp-cta-panel lp-spotlight' data-reveal=''>
                        <div className='lp-cta-waves' aria-hidden='true' />
                        <div className='lp-cta-content'>
                            <div className='lp-cta-brand'>
                                <BrandMark size={44} />
                            </div>
                            <h2>Ready to see what your hardware is actually doing?</h2>
                            <p>
                                Create your private account in seconds, drop the Rust agent onto your first machine, and
                                watch live telemetry flow into your workspace.
                            </p>
                            <div className='lp-hero-cta'>
                                {signedIn ? (
                                    <Link className='lp-btn-primary' href={userWorkspace}>
                                        <span>Go to your workspace</span>
                                        <LuArrowRight aria-hidden='true' />
                                    </Link>
                                ) : (
                                    <>
                                        <Link className='lp-btn-primary' href='/register'>
                                            <span>Create free account</span>
                                            <LuArrowRight aria-hidden='true' />
                                        </Link>
                                        <Link className='lp-btn-ghost' href='/login'>
                                            <span>Log in</span>
                                        </Link>
                                    </>
                                )}
                            </div>
                        </div>
                    </section>
                </section>
            </main>

            <footer className='lp-footer'>
                <div className='lp-footer-inner'>
                    <div className='lp-footer-brand'>
                        <Link href='/' className='wordmark lp-wordmark'>
                            <BrandMark size={26} />
                            <span>{siteName}</span>
                        </Link>
                        <p>Live hardware monitoring for your machines, desktop HUD, and containerized workloads.</p>
                    </div>
                    <nav className='lp-footer-nav' aria-label='Footer navigation'>
                        <a href='#features'>Features</a>
                        <a href='#setup'>Setup</a>
                        <a href='#platforms'>Platforms</a>
                        {signedIn ? (
                            <>
                                <Link href={userWorkspace}>Workspace</Link>
                                <Link href='/downloads'>Downloads</Link>
                                <Link href='/profile'>Profile</Link>
                            </>
                        ) : (
                            <>
                                <Link href='/login'>Log in</Link>
                                <Link href='/register'>Register</Link>
                            </>
                        )}
                    </nav>
                </div>
                <div className='lp-footer-bottom'>
                    <span>
                        © {new Date().getFullYear()} {siteName}
                    </span>
                    <span className='lp-footer-host'>
                        <i className='status-dot online lp-dot-pulse' aria-hidden='true' />
                        {hostLabel}
                    </span>
                </div>
            </footer>
        </div>
    )
}
