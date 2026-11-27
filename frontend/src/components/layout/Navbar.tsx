'use client'
import Link from 'next/link'
import Image from 'next/image'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { DropdownMenu } from 'radix-ui'
import { LuArrowUpRight, LuDownload, LuGauge, LuMenu, LuSlidersHorizontal, LuUserRound } from 'react-icons/lu'
import { useSession } from '@/lib/use-session'
import { workspaceHref } from '@/lib/auth-redirect'
import { desktopPlatform, useOverlayStatus } from '@/lib/native/desktop'
import { isDesktop } from '@/lib/native/platform'
import DesktopUpdateButton from '@/components/desktop/DesktopUpdateButton'
import PerformanceMonitor from '@/components/desktop/PerformanceMonitor'

export default function Navbar({ logoOnly = false }: { logoOnly?: boolean }) {
    const { data: session, isPending } = useSession()
    const pathname = usePathname().replace(/\/$/, '')
    const settingsHref =
        pathname === '/profile' || pathname === '/downloads' ? '/desktop?from=' + pathname.slice(1) : '/desktop'
    const [desktop, setDesktop] = useState(false)
    const [monitorOpen, setMonitorOpen] = useState(false)
    const skipMenuFocusRef = useRef(false)
    const overlayRunning = useOverlayStatus()?.running === true
    useEffect(() => setDesktop(isDesktop && Boolean(desktopPlatform())), [])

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
                    <nav aria-label='Main navigation'>
                        <div className='hidden items-center gap-2 min-[681px]:flex'>
                            {isDesktop ? (
                                <DesktopUpdateButton />
                            ) : (
                                <Link
                                    className='nav-account'
                                    href='/downloads'
                                    aria-current={pathname === '/downloads' ? 'page' : undefined}
                                >
                                    <LuDownload aria-hidden='true' />
                                    Download
                                </Link>
                            )}
                            {desktop && (
                                <button type='button' className='nav-account' onClick={() => setMonitorOpen(true)}>
                                    <LuGauge aria-hidden='true' />
                                    Performance Monitor
                                    {overlayRunning && (
                                        <i
                                            className='status-dot online'
                                            role='img'
                                            aria-label='Running'
                                            title='Running'
                                        />
                                    )}
                                </button>
                            )}
                            {pathname !== '/desktop' && (
                                <Link className='nav-account' href={settingsHref}>
                                    <LuSlidersHorizontal aria-hidden='true' />
                                    Settings
                                </Link>
                            )}
                            <Link className='nav-account' href={session ? '/profile' : '/login'}>
                                <LuUserRound className='max-[420px]:hidden' />
                                {session ? 'Profile' : 'Log in'}
                                <LuArrowUpRight className='max-[420px]:hidden' />
                            </Link>
                        </div>
                        <div className='flex items-center gap-2 min-[681px]:hidden'>
                            {isDesktop && <DesktopUpdateButton />}
                            <DropdownMenu.Root>
                                <DropdownMenu.Trigger asChild>
                                    <button type='button' className='nav-account' aria-label='Menu'>
                                        <LuMenu aria-hidden='true' />
                                        {overlayRunning && <i className='status-dot online' aria-hidden='true' />}
                                    </button>
                                </DropdownMenu.Trigger>
                                <DropdownMenu.Portal>
                                    <DropdownMenu.Content
                                        className='pop-menu nav-dropdown-menu'
                                        align='end'
                                        sideOffset={8}
                                        collisionPadding={12}
                                        onCloseAutoFocus={(event) => {
                                            if (!skipMenuFocusRef.current) return
                                            skipMenuFocusRef.current = false
                                            event.preventDefault()
                                        }}
                                    >
                                        {desktop && (
                                            <DropdownMenu.Item
                                                onSelect={() => {
                                                    skipMenuFocusRef.current = true
                                                    setMonitorOpen(true)
                                                }}
                                            >
                                                <LuGauge aria-hidden='true' />
                                                <span>Performance Monitor</span>
                                                {overlayRunning && (
                                                    <i
                                                        className='status-dot online ml-auto'
                                                        role='img'
                                                        aria-label='Running'
                                                    />
                                                )}
                                            </DropdownMenu.Item>
                                        )}
                                        {!isDesktop && (
                                            <DropdownMenu.Item asChild>
                                                <Link
                                                    href='/downloads'
                                                    aria-current={pathname === '/downloads' ? 'page' : undefined}
                                                >
                                                    <LuDownload aria-hidden='true' />
                                                    <span>Download</span>
                                                </Link>
                                            </DropdownMenu.Item>
                                        )}
                                        {pathname !== '/desktop' && (
                                            <DropdownMenu.Item asChild>
                                                <Link href={settingsHref}>
                                                    <LuSlidersHorizontal aria-hidden='true' />
                                                    <span>Settings</span>
                                                </Link>
                                            </DropdownMenu.Item>
                                        )}
                                        <DropdownMenu.Item asChild>
                                            <Link href={session ? '/profile' : '/login'}>
                                                <LuUserRound aria-hidden='true' />
                                                <span>{session ? 'Profile' : 'Log in'}</span>
                                            </Link>
                                        </DropdownMenu.Item>
                                    </DropdownMenu.Content>
                                </DropdownMenu.Portal>
                            </DropdownMenu.Root>
                        </div>
                    </nav>
                )}
            </header>
            {desktop && <PerformanceMonitor open={monitorOpen} onOpenChange={setMonitorOpen} />}
        </>
    )
}
