'use client'

import { useState } from 'react'
import { FaApple, FaLinux, FaWindows } from 'react-icons/fa'
import { SiDocker, SiKubernetes } from 'react-icons/si'
import { LuCheck, LuCopy, LuRadio, LuShieldCheck, LuTerminal } from 'react-icons/lu'
import { usePointerVars } from './motion'

type TargetId = 'macos' | 'linux' | 'windows' | 'docker' | 'kubernetes'

const targets: {
    id: TargetId
    label: string
    Icon: typeof FaApple
    command: string
    hint: string
}[] = [
    {
        id: 'macos',
        label: 'macOS',
        Icon: FaApple,
        command: '/usr/local/bin/nodestats setup',
        hint: 'Apple Silicon & Intel PKG + menu-bar desktop app',
    },
    {
        id: 'linux',
        label: 'Linux',
        Icon: FaLinux,
        command: './nodestats setup',
        hint: 'x64 & ARM64 static agent + systemd user service',
    },
    {
        id: 'windows',
        label: 'Windows',
        Icon: FaWindows,
        command: '.\\nodestats-agent.exe setup',
        hint: 'x64 & ARM64 installer + Performance Monitor HUD',
    },
    {
        id: 'docker',
        label: 'Docker',
        Icon: SiDocker,
        command: 'docker compose up -d nodestats-client',
        hint: 'Reports host & container metrics across Compose stacks',
    },
    {
        id: 'kubernetes',
        label: 'Kubernetes',
        Icon: SiKubernetes,
        command: 'kubectl apply -f nodestats-kubernetes.yaml',
        hint: 'Persistent pairing volume survives pod restarts',
    },
]

const pairCode = ['N', '8', '4', 'K', '2', 'X']

export default function InstallFlow({ tick }: { tick: number }) {
    const [targetId, setTargetId] = useState<TargetId>('macos')
    const [copied, setCopied] = useState(false)
    const panelRef = usePointerVars<HTMLDivElement>()
    const active = targets.find((item) => item.id === targetId) ?? targets[0]!

    // Smoothly cycles through the 6 characters + paired confirmation state
    const phase = tick % 9
    const paired = phase >= 6

    function copy() {
        void navigator.clipboard?.writeText(active.command).then(() => {
            setCopied(true)
            window.setTimeout(() => setCopied(false), 1600)
        })
    }

    return (
        <section id='setup' className='lp-section'>
            <div className='lp-section-head' data-reveal=''>
                <span className='lp-kicker'>30-second onboarding</span>
                <h2>Install the agent, approve one code, watch it stream.</h2>
                <p>
                    No YAML labyrinth, no exposed SSH ports, no shared API keys pasted into shell history. Every node
                    negotiates its own credential right inside your signed-in session.
                </p>
            </div>

            <div ref={panelRef} className='lp-flow-card lp-spotlight' data-reveal=''>
                <div className='lp-flow-tabs' role='tablist' aria-label='Collector install platform'>
                    {targets.map(({ id, label, Icon }) => (
                        <button
                            key={id}
                            type='button'
                            role='tab'
                            aria-selected={targetId === id}
                            className={`lp-flow-tab ${targetId === id ? 'is-active' : ''}`}
                            onClick={() => setTargetId(id)}
                        >
                            <Icon aria-hidden='true' />
                            <span>{label}</span>
                        </button>
                    ))}
                </div>

                <div className='lp-flow-grid'>
                    <div className='lp-terminal'>
                        <div className='lp-terminal-head'>
                            <LuTerminal aria-hidden='true' />
                            <span>{active.label} terminal</span>
                            <button type='button' className='lp-copy-btn' onClick={copy}>
                                {copied ? <LuCheck aria-hidden='true' /> : <LuCopy aria-hidden='true' />}
                                <span>{copied ? 'Copied' : 'Copy'}</span>
                            </button>
                        </div>

                        <div className='lp-terminal-body'>
                            <div className='lp-term-line'>
                                <span className='lp-term-prompt'>$</span>
                                <code>{active.command}</code>
                            </div>
                            <div className='lp-term-out'>
                                <p>Connecting to https://nodestats.hu…</p>
                                <p>
                                    Pairing code: <strong className='lp-term-code'>{pairCode.join('')}</strong>
                                </p>
                                <p className={paired ? 'lp-term-ok' : 'lp-term-wait'}>
                                    {paired
                                        ? '✓ Approved by your workspace · streaming sensors every 2s'
                                        : '◌ Waiting for approval in Connect node…'}
                                </p>
                            </div>
                        </div>
                        <p className='lp-term-hint'>{active.hint}</p>
                    </div>

                    <div className='lp-signal-bridge' aria-hidden='true'>
                        <svg viewBox='0 0 120 80' className='lp-signal-svg'>
                            <path d='M 4 40 C 40 40, 80 40, 116 40' className='lp-signal-track' />
                            <path d='M 4 40 C 40 40, 80 40, 116 40' className='lp-signal-beam' />
                            <circle r='4' className='lp-signal-packet'>
                                <animateMotion
                                    dur='2.1s'
                                    repeatCount='indefinite'
                                    path='M 4 40 C 40 40, 80 40, 116 40'
                                />
                            </circle>
                            <circle r='3' className='lp-signal-packet lp-packet-2'>
                                <animateMotion
                                    dur='2.1s'
                                    begin='1.05s'
                                    repeatCount='indefinite'
                                    path='M 4 40 C 40 40, 80 40, 116 40'
                                />
                            </circle>
                        </svg>
                        <span className='lp-signal-pill'>
                            <LuRadio /> TLS + node token
                        </span>
                    </div>

                    <div className={`lp-pair-box ${paired ? 'is-paired' : ''}`}>
                        <div className='lp-pair-head'>
                            <LuShieldCheck aria-hidden='true' />
                            <span>Approve in Workspace</span>
                        </div>
                        <div className='lp-pair-digits' aria-label='Pairing code animation'>
                            {pairCode.map((char, idx) => (
                                <span key={idx} className={`lp-pair-slot ${paired || idx <= phase ? 'is-lit' : ''}`}>
                                    {paired || idx <= phase ? char : '·'}
                                </span>
                            ))}
                        </div>
                        <div className='lp-pair-status'>
                            <i className={`status-dot ${paired ? 'online lp-dot-pulse' : ''}`} aria-hidden='true' />
                            <span>{paired ? 'Node paired · live telemetry active' : 'Verifying device key…'}</span>
                        </div>
                    </div>
                </div>
            </div>
        </section>
    )
}
