'use client'
import Link from 'next/link'
import Image from 'next/image'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { LuArrowUpRight, LuDownload, LuGauge, LuSlidersHorizontal, LuUserRound } from 'react-icons/lu'
import { useSession } from '@/lib/use-session'
import { workspaceHref } from '@/lib/auth-redirect'
import { desktopPlatform, useOverlayStatus } from '@/lib/native/desktop'
import { isDesktop } from '@/lib/native/platform'
import DesktopUpdateButton from '@/components/desktop/DesktopUpdateButton'
import PerformanceMonitor from '@/components/desktop/PerformanceMonitor'
import NotificationInbox from '@/components/layout/NotificationInbox'

export default function Navbar({ logoOnly = false }: { logoOnly?: boolean }) {
    const { data: session, isPending } = useSession()
    const pathname = usePathname().replace(/\/$/, '')
    const settingsHref =
        pathname === '/profile' || pathname === '/downloads' ? '/desktop?from=' + pathname.slice(1) : '/desktop'
    const [desktop, setDesktop] = useState(false)
    const [monitorOpen, setMonitorOpen] = useState(false)
    const overlayRunning = useOverlayStatus()?.running === true
    useEffect(() => setDesktop(isDesktop && Boolean(desktopPlatform())), [])

    const profileLabel = session ? 'Profile' : 'Log in'
    const profileLink = (
        <Link
            className='nav-account min-h-8.5 shrink-0 justify-center focus-visible:ring-2 focus-visible:ring-primary'
            href={session ? '/profile' : '/login'}
            aria-label={profileLabel}
            title={profileLabel}
            aria-current={pathname === '/profile' ? 'page' : undefined}
        >
            <LuUserRound aria-hidden='true' />
            <span className='desktop-nav-label'>{profileLabel}</span>
            <LuArrowUpRight className='desktop-nav-label' aria-hidden='true' />
        </Link>
    )

    return (
        <>
            <header className='mast'>
                <Link
                    className='wordmark'
                    href={session ? workspaceHref(session.user.id) : '/'}
                    aria-label='NodeStats home'
                >
                    <Image src='/nodestats.png' alt='' width={30} height={30} unoptimized />
                    NodeStats
                </Link>
                {!logoOnly && (isDesktop || (!isPending && session)) && (
                    <nav aria-label='Main navigation' className='desktop-nav flex min-w-0 flex-1 items-center gap-2'>
                        <div className='desktop-nav-available'>
                            <div className='desktop-nav-actions'>
                                {desktop && (
                                    <button
                                        type='button'
                                        className='nav-account'
                                        aria-label={
                                            overlayRunning ? 'Performance Monitor (running)' : 'Performance Monitor'
                                        }
                                        title='Performance Monitor'
                                        onClick={() => setMonitorOpen(true)}
                                    >
                                        <LuGauge aria-hidden='true' />
                                        <span className='desktop-nav-label'>Performance Monitor</span>
                                        {overlayRunning && <i className='status-dot online' aria-hidden='true' />}
                                    </button>
                                )}
                                {!isDesktop && (
                                    <Link
                                        className='nav-account'
                                        href='/downloads'
                                        aria-label='Download'
                                        title='Download'
                                        aria-current={pathname === '/downloads' ? 'page' : undefined}
                                    >
                                        <LuDownload aria-hidden='true' />
                                        <span className='desktop-nav-label'>Download</span>
                                    </Link>
                                )}
                                {pathname !== '/desktop' && (
                                    <Link
                                        className='nav-account'
                                        href={settingsHref}
                                        aria-label='Settings'
                                        title='Settings'
                                    >
                                        <LuSlidersHorizontal aria-hidden='true' />
                                        <span className='desktop-nav-label'>Settings</span>
                                    </Link>
                                )}
                                {profileLink}
                            </div>
                        </div>
                        {isDesktop && <DesktopUpdateButton />}
                        {!isPending && session && <NotificationInbox key={session.user.id} user={session.user.id} />}
                    </nav>
                )}
            </header>
            {desktop && <PerformanceMonitor open={monitorOpen} onOpenChange={setMonitorOpen} />}
        </>
    )
}
