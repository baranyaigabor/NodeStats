'use client'

import Link from 'next/link'
import { useState, type ReactNode } from 'react'
import type { EnrollmentPlatform } from '@fullstack-starter/shared'
import { FaApple, FaLinux, FaWindows } from 'react-icons/fa'
import { SiDocker, SiKubernetes } from 'react-icons/si'
import { LuArrowUpRight, LuDownload, LuGithub, LuPackage, LuShieldCheck, LuTerminal } from 'react-icons/lu'
import ComposeSnippet from './ComposeSnippet'
import CopyButton from './CopyButton'
import { composeTarget, kubernetesTarget } from './container-targets'
import { KUBERNETES_MANIFEST_FILE } from './download-files'
import EnrollmentPanel, { type EnrollmentTarget } from './EnrollmentPanel'
import { enrollmentLines, type InstallShell } from './install-command'

export type DownloadFile = { label: string; file: string }
export type DesktopPlatform = { name: string; id: 'macos' | 'windows' | 'linux'; files: DownloadFile[] }

export type DownloadsHubProps = {
    isDesktop: boolean
    releaseAvailable: boolean
    collectorVersion: string
    collectorFiles: DownloadFile[]
    collectorChecksumFile: string
    desktopVersion?: string
    desktopChecksumFile: string
    desktopPlatforms: DesktopPlatform[]
    manualDesktopRelease: boolean
    publishedCliVersion?: string
    browserDownloadsUrl: string
    githubRepoUrl: string
    githubReleasesUrl: string
}

type InstallTabId = 'homebrew' | 'apt' | 'dnf' | 'script' | 'windows'

type InstallTab = {
    id: InstallTabId
    label: string
    badge: string
    commands: string[]
    note: string
    enrollment: { shell: InstallShell; binary: string; platform?: EnrollmentPlatform }
}

const posixEnrollment = { shell: 'posix', binary: 'nodestats' } as const

const installTabs: InstallTab[] = [
    {
        id: 'homebrew',
        label: 'macOS',
        badge: 'Homebrew',
        commands: ['brew install nodestats', 'nodestats setup'],
        note: 'Or install directly from the tap before core merges: brew install baranyaigabor/tap/nodestats',
        enrollment: { ...posixEnrollment, platform: 'macos' },
    },
    {
        id: 'apt',
        label: 'Debian / Ubuntu',
        badge: 'APT',
        commands: [
            'curl -fsSL https://baranyaigabor.github.io/NodeStats/apt/gpg.key | sudo gpg --dearmor -o /usr/share/keyrings/nodestats.gpg',
            'echo "deb [signed-by=/usr/share/keyrings/nodestats.gpg] https://baranyaigabor.github.io/NodeStats/apt stable main" | sudo tee /etc/apt/sources.list.d/nodestats.list',
            'sudo apt update && sudo apt install -y nodestats',
            'nodestats setup',
        ],
        note: 'Signed repository upgrades automatically on sudo apt upgrade.',
        enrollment: { ...posixEnrollment, platform: 'linux' },
    },
    {
        id: 'dnf',
        label: 'Fedora / RHEL',
        badge: 'DNF',
        commands: [
            'sudo curl -fsSL https://raw.githubusercontent.com/baranyaigabor/NodeStats/main/packaging/rpm/nodestats.repo -o /etc/yum.repos.d/nodestats.repo',
            'sudo dnf install -y nodestats',
            'nodestats setup',
        ],
        note: 'Supports Fedora, RHEL, Rocky Linux, and AlmaLinux via sudo dnf upgrade.',
        enrollment: { ...posixEnrollment, platform: 'linux' },
    },
    {
        id: 'script',
        label: 'Universal Shell',
        badge: 'macOS · Linux',
        commands: [
            'curl -fsSL https://raw.githubusercontent.com/baranyaigabor/NodeStats/main/scripts/install.sh | sh',
            'nodestats setup',
        ],
        note: 'Detects OS and CPU arch, verifies SHA-256 checksums, and installs to /usr/local/bin.',
        enrollment: posixEnrollment,
    },
    {
        id: 'windows',
        label: 'Windows',
        badge: 'PowerShell',
        commands: ['.\\nodestats-agent.exe setup'],
        note: 'Download the Windows agent or Desktop installer below, then run setup to register startup.',
        enrollment: { shell: 'powershell', binary: '.\\nodestats-agent.exe', platform: 'windows' },
    },
]

function installTarget(tab: InstallTab): EnrollmentTarget {
    const { shell, binary, platform } = tab.enrollment
    return {
        slot: tab.id,
        title: 'Personal install command',
        caption: 'Personal install',
        prompt: tab.id === 'windows' ? '>' : '$',
        platform,
        build: ({ server, token, label }) => [
            ...tab.commands.slice(0, -1),
            ...enrollmentLines({ shell, binary, server, token, label }),
        ],
    }
}

const platformIcons: Record<DesktopPlatform['id'], typeof FaApple> = {
    macos: FaApple,
    windows: FaWindows,
    linux: FaLinux,
}

function TabIcon({ id }: { id: InstallTabId }) {
    if (id === 'homebrew') return <FaApple aria-hidden='true' />
    if (id === 'windows') return <FaWindows aria-hidden='true' />
    if (id === 'script') return <LuTerminal aria-hidden='true' />
    return <FaLinux aria-hidden='true' />
}

function DownloadPill({ file, children }: { file: string; children: ReactNode }) {
    return (
        <a className='platform-download' href={'/downloads/' + file} download={file}>
            <LuDownload aria-hidden='true' />
            <span>{children}</span>
        </a>
    )
}

export default function DownloadsHub({
    isDesktop,
    releaseAvailable,
    collectorVersion,
    collectorFiles,
    collectorChecksumFile,
    desktopVersion,
    desktopChecksumFile,
    desktopPlatforms,
    manualDesktopRelease,
    publishedCliVersion,
    browserDownloadsUrl,
    githubRepoUrl,
    githubReleasesUrl,
}: DownloadsHubProps) {
    const [activeTab, setActiveTab] = useState<InstallTabId>('homebrew')
    const currentTab = installTabs.find((item) => item.id === activeTab) ?? installTabs[0]!

    if (isDesktop) {
        return (
            <div className='downloads-wrap'>
                <div className='dl-desktop-card'>
                    <span className='dl-kicker'>
                        <span className='dl-dot' aria-hidden='true' />
                        Client downloads
                    </span>
                    <h1>Downloads</h1>
                    <p>Open the web downloads page to grab CLI packages, installers, and container manifests.</p>
                    <a className='install-download' href={browserDownloadsUrl}>
                        <LuDownload aria-hidden='true' /> Open downloads in browser
                        <LuArrowUpRight aria-hidden='true' />
                    </a>
                </div>
            </div>
        )
    }

    return (
        <div className='downloads-wrap'>
            <header className='dl-hero'>
                <div className='dl-hero-copy'>
                    <span className='dl-kicker'>
                        <span className='dl-dot' aria-hidden='true' />
                        Client distribution
                    </span>
                    <h1>Install NodeStats on every host.</h1>
                    <p>
                        Stream CPU, GPU, memory, power, thermal, storage, Docker, and Kubernetes metrics with a single
                        open-source Rust agent—via package managers, desktop apps, or standalone archives.
                    </p>
                </div>

                <div className='dl-meta-strip'>
                    <span className='dl-pill'>
                        <LuTerminal aria-hidden='true' /> CLI v{collectorVersion}
                    </span>
                    {desktopVersion && (
                        <span className='dl-pill'>
                            <LuPackage aria-hidden='true' /> Desktop v{desktopVersion}
                        </span>
                    )}
                    <span className='dl-pill'>
                        <LuShieldCheck aria-hidden='true' /> MIT Open Source
                    </span>
                    <a className='dl-pill dl-pill-link' href={githubRepoUrl} target='_blank' rel='noopener noreferrer'>
                        <LuGithub aria-hidden='true' /> baranyaigabor/NodeStats
                        <LuArrowUpRight aria-hidden='true' />
                    </a>
                </div>
            </header>

            <section className='dl-section' aria-labelledby='cli-title'>
                <div className='dl-section-head'>
                    <div>
                        <span className='dl-kicker'>Package managers &amp; quick install</span>
                        <h2 id='cli-title'>Rust collector CLI</h2>
                    </div>
                    <a className='dl-ext-link' href={githubReleasesUrl} target='_blank' rel='noopener noreferrer'>
                        <LuGithub aria-hidden='true' />
                        GitHub Releases
                        <LuArrowUpRight aria-hidden='true' />
                    </a>
                </div>

                <div className='dl-console'>
                    <div className='dl-tabs' role='tablist' aria-label='Package manager platform'>
                        {installTabs.map((tab) => (
                            <button
                                key={tab.id}
                                type='button'
                                role='tab'
                                aria-selected={activeTab === tab.id}
                                className={`dl-tab ${activeTab === tab.id ? 'is-active' : ''}`}
                                onClick={() => setActiveTab(tab.id)}
                            >
                                <TabIcon id={tab.id} />
                                <span>{tab.label}</span>
                                <small>{tab.badge}</small>
                            </button>
                        ))}
                    </div>

                    <div className='dl-terminal'>
                        <div className='dl-terminal-head'>
                            <LuTerminal aria-hidden='true' />
                            <span>
                                {currentTab.label} · {currentTab.badge}
                            </span>
                            <CopyButton text={currentTab.commands.join('\n')} label='Copy commands' />
                        </div>
                        <div className='dl-terminal-body'>
                            {currentTab.commands.map((line) => (
                                <div key={line} className='dl-term-line'>
                                    <span className='dl-term-prompt' aria-hidden='true'>
                                        {currentTab.id === 'windows' ? '>' : '$'}
                                    </span>
                                    <code>{line}</code>
                                </div>
                            ))}
                        </div>
                        <div className='dl-terminal-foot'>
                            <span>{currentTab.note}</span>
                        </div>
                    </div>

                    <EnrollmentPanel target={installTarget(currentTab)} listPending />

                    <div className='dl-steps'>
                        <div className='dl-step'>
                            <b>01</b>
                            <span>Install the CLI binary via Homebrew, APT, DNF, or shell script</span>
                        </div>
                        <div className='dl-step'>
                            <b>02</b>
                            <span>
                                Run <code>nodestats setup</code> to print your one-time pairing code
                            </span>
                        </div>
                        <div className='dl-step'>
                            <b>03</b>
                            <span>
                                Approve in{' '}
                                <Link href='/user' className='underline'>
                                    Connect node
                                </Link>{' '}
                                to start background reporting
                            </span>
                        </div>
                    </div>
                </div>

                <div className='dl-archives'>
                    <div className='dl-archives-head'>
                        <div>
                            <h3>Direct binaries &amp; installers</h3>
                            <p>
                                Prebuilt standalone executables (v{collectorVersion}) for offline setups. After macOS{' '}
                                <code>.pkg</code> run <code>/usr/local/bin/nodestats setup</code>; on Linux extract and
                                run <code>./nodestats setup</code>.{' '}
                                {publishedCliVersion
                                    ? 'On Windows, run the agent with setup in PowerShell.'
                                    : 'On Windows, choose setup at the end of the installer.'}
                            </p>
                        </div>
                        <a className='dl-checksum-link' href={'/downloads/' + collectorChecksumFile} download>
                            <LuShieldCheck aria-hidden='true' />
                            SHA-256 checksums
                        </a>
                    </div>
                    <div className='platform-actions'>
                        {collectorFiles.map(({ label, file }) => (
                            <DownloadPill key={file} file={file}>
                                {label}
                            </DownloadPill>
                        ))}
                    </div>
                </div>
            </section>

            {releaseAvailable && (
                <section className='dl-section' aria-labelledby='desktop-title'>
                    <div className='dl-section-head'>
                        <div>
                            <span className='dl-kicker'>Tray, alerts &amp; performance monitor</span>
                            <h2 id='desktop-title'>Desktop applications</h2>
                        </div>
                        <a className='dl-checksum-link' href={'/downloads/' + desktopChecksumFile} download>
                            <LuShieldCheck aria-hidden='true' />
                            Desktop SHA-256 checksums
                        </a>
                    </div>
                    {desktopVersion && (
                        <p className='dl-section-sub'>
                            Latest desktop release v{desktopVersion}. Includes menu-bar telemetry, native alerts, Task
                            Manager window, and Performance Monitor overlay.
                        </p>
                    )}
                    <div className='platform-list'>
                        {desktopPlatforms.map(({ name, id, files }) => {
                            const Icon = platformIcons[id]
                            return (
                                <article className='desktop-platform' key={name}>
                                    <div className='dl-platform-top'>
                                        <h3>
                                            <Icon aria-hidden='true' />
                                            <span>{name}</span>
                                        </h3>
                                        {desktopVersion && <span className='dl-ver-chip'>v{desktopVersion}</span>}
                                    </div>
                                    <div className='platform-actions'>
                                        {files.map(({ label, file }) => (
                                            <DownloadPill key={file} file={file}>
                                                {label}
                                            </DownloadPill>
                                        ))}
                                    </div>
                                </article>
                            )
                        })}
                    </div>
                    {manualDesktopRelease && (
                        <p className='dl-footnote'>
                            On Linux, extract the archive and launch NodeStats from the extracted folder.
                        </p>
                    )}
                </section>
            )}

            <section className='dl-section' aria-labelledby='container-title'>
                <div className='dl-section-head'>
                    <div>
                        <span className='dl-kicker'>Workloads &amp; clusters</span>
                        <h2 id='container-title'>Container setup</h2>
                    </div>
                </div>
                <p className='dl-section-sub'>
                    Each client reports its own container and pairs across restarts using a mounted state volume.
                </p>
                <div className='install-grid'>
                    <article className='dl-card'>
                        <h3>
                            <SiDocker aria-hidden='true' />
                            Docker Compose
                        </h3>
                        <p>
                            Clone or point to the{' '}
                            <a href={githubRepoUrl} className='underline' target='_blank' rel='noopener noreferrer'>
                                NodeStats client repo
                            </a>
                            , save this as <code>compose.yaml</code>, and start the collector:
                        </p>
                        <ComposeSnippet />
                        <EnrollmentPanel target={composeTarget} />
                        <div className='dl-terminal'>
                            <div className='dl-terminal-head'>
                                <LuTerminal aria-hidden='true' />
                                <span>Start &amp; view pairing code</span>
                                <CopyButton
                                    text={
                                        'docker compose up -d --build nodestats-client\ndocker compose logs -f nodestats-client'
                                    }
                                />
                            </div>
                            <div className='dl-terminal-body'>
                                <div className='dl-term-line'>
                                    <span className='dl-term-prompt' aria-hidden='true'>
                                        $
                                    </span>
                                    <code>docker compose up -d --build nodestats-client</code>
                                </div>
                                <div className='dl-term-line'>
                                    <span className='dl-term-prompt' aria-hidden='true'>
                                        $
                                    </span>
                                    <code>docker compose logs -f nodestats-client</code>
                                </div>
                            </div>
                        </div>
                    </article>

                    <article className='dl-card'>
                        <h3>
                            <SiKubernetes aria-hidden='true' />
                            Kubernetes
                        </h3>
                        <p>
                            Run one collector in your cluster with a persistent volume so the paired identity survives
                            pod restarts.
                        </p>
                        <a
                            className='install-download'
                            href={'/downloads/' + KUBERNETES_MANIFEST_FILE}
                            download={KUBERNETES_MANIFEST_FILE}
                        >
                            <LuDownload aria-hidden='true' />
                            Download manifest
                        </a>
                        <EnrollmentPanel target={kubernetesTarget} />
                        <div className='dl-terminal'>
                            <div className='dl-terminal-head'>
                                <LuTerminal aria-hidden='true' />
                                <span>Build &amp; deploy manifest</span>
                                <CopyButton
                                    text={
                                        'docker build -t nodestats-client:local https://github.com/baranyaigabor/NodeStats.git\nkubectl apply -f nodestats-kubernetes.yaml\nkubectl logs -f deployment/nodestats-client'
                                    }
                                />
                            </div>
                            <div className='dl-terminal-body'>
                                <div className='dl-term-line'>
                                    <span className='dl-term-prompt' aria-hidden='true'>
                                        $
                                    </span>
                                    <code>
                                        docker build -t nodestats-client:local
                                        https://github.com/baranyaigabor/NodeStats.git
                                    </code>
                                </div>
                                <div className='dl-term-line'>
                                    <span className='dl-term-prompt' aria-hidden='true'>
                                        $
                                    </span>
                                    <code>kubectl apply -f nodestats-kubernetes.yaml</code>
                                </div>
                                <div className='dl-term-line'>
                                    <span className='dl-term-prompt' aria-hidden='true'>
                                        $
                                    </span>
                                    <code>kubectl logs -f deployment/nodestats-client</code>
                                </div>
                            </div>
                        </div>
                    </article>
                </div>
            </section>
        </div>
    )
}
