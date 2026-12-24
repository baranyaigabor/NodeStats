'use client'

import Link from 'next/link'
import { Popover } from 'radix-ui'
import { useEffect, useId, useRef, useState } from 'react'
import { LuBell, LuServer, LuX } from 'react-icons/lu'
import { toast } from 'sonner'
import { extractAlertEvidence } from '@fullstack-starter/shared'
import { acknowledge, acknowledgeAll, useAlertInbox, visibleNotifications } from '@/components/desktop/alert-inbox'
import { useAlertSnoozes } from '@/components/desktop/alert-snooze'
import AlertEvidenceBlock from '@/components/monitor/AlertEvidenceBlock'
import { alertHistoryHref, alertTimelineQuery, openAlertHistory } from '@/components/monitor/alert-evidence-model'
import { localNodeId } from '@/lib/native/desktop'
import { workspaceHref } from '@/lib/auth-redirect'

const textButton =
    'rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary'
const iconButton =
    'grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary'

export default function NotificationInbox({ user }: { user?: string }) {
    const [open, setOpen] = useState(false)
    const heading = useId()
    const close = useRef<HTMLButtonElement>(null)
    const notifications = visibleNotifications(useAlertInbox(user))
    const count = notifications.length
    const { entries, quickSnooze, resume } = useAlertSnoozes(user)
    const everything = entries.find(({ scope }) => scope.kind === 'account')

    function toggleSnooze() {
        const change = everything ? resume([everything]) : quickSnooze([{ kind: 'account' }])
        void change.catch(() => toast.error('Could not update the snooze.'))
    }

    useEffect(() => {
        const show = () => setOpen(true)
        if (window.location.hash === '#alert-inbox') show()
        window.addEventListener('nodestats:open-alert-inbox', show)
        return () => window.removeEventListener('nodestats:open-alert-inbox', show)
    }, [])

    return (
        <Popover.Root open={open} onOpenChange={setOpen}>
            <Popover.Trigger asChild>
                <button
                    type='button'
                    className='nav-account relative min-h-8.5 shrink-0 justify-center focus-visible:ring-2 focus-visible:ring-primary'
                    aria-label={count ? `Notifications (${count})` : 'Notifications'}
                    title='Notifications'
                >
                    <LuBell aria-hidden='true' />
                    {count > 0 && (
                        <span
                            className='absolute -top-1.5 -right-1.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-primary px-1 text-[10px] leading-none font-bold text-primary-foreground tabular-nums'
                            aria-hidden='true'
                        >
                            {count}
                        </span>
                    )}
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    aria-labelledby={heading}
                    className='motion-popover z-[12] w-[min(360px,calc(100vw-24px))] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl'
                    align='end'
                    sideOffset={10}
                    collisionPadding={12}
                    onOpenAutoFocus={(event) => {
                        event.preventDefault()
                        close.current?.focus()
                    }}
                >
                    <div className='flex items-center justify-between gap-3 border-b border-border px-3.5 py-2.5'>
                        <h2 id={heading} className='font-semibold'>
                            Notifications
                        </h2>
                        <div className='flex shrink-0 items-center gap-1.5'>
                            <button type='button' className={textButton} onClick={toggleSnooze}>
                                {everything ? 'Resume alerts' : 'Snooze 1 h'}
                            </button>
                            {count > 0 && (
                                <button
                                    type='button'
                                    className={textButton}
                                    onClick={() => {
                                        close.current?.focus()
                                        void acknowledgeAll(user, notifications)
                                    }}
                                >
                                    Clear all
                                </button>
                            )}
                            <Popover.Close ref={close} className={iconButton} aria-label='Close notifications'>
                                <LuX aria-hidden='true' />
                            </Popover.Close>
                        </div>
                    </div>
                    {everything && (
                        <p className='border-b border-border px-3.5 py-2 text-xs text-muted-foreground'>
                            Alerts are snoozed until{' '}
                            <time dateTime={new Date(everything.mutedUntil).toISOString()}>
                                {new Date(everything.mutedUntil).toLocaleTimeString()}
                            </time>
                            .
                        </p>
                    )}
                    {count === 0 ? (
                        <p className='px-3.5 py-5 text-sm text-muted-foreground'>No notifications.</p>
                    ) : (
                        <ul className='grid max-h-[min(440px,calc(var(--radix-popover-content-available-height)-52px))] gap-2 overflow-y-auto overscroll-contain p-2.5'>
                            {notifications.map((incident) => {
                                const date = new Date(incident.at)
                                const detail = incident.body
                                const nodePrefix = incident.name + ' · '
                                const evidence =
                                    incident.status === 'firing' ? extractAlertEvidence(incident.data) : null
                                const local = incident.id === localNodeId
                                const target = { id: incident.id, name: incident.name }
                                return (
                                    <li
                                        key={JSON.stringify([
                                            incident.id,
                                            incident.rule,
                                            incident.opened,
                                            incident.status,
                                        ])}
                                        className='relative'
                                    >
                                        <Link
                                            className='group grid grid-cols-[auto_minmax(0,1fr)] gap-2.5 rounded-lg border border-border bg-card p-2.5 hover:border-primary/40 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset'
                                            href={workspaceHref(user) + '?node=' + encodeURIComponent(incident.id)}
                                            onNavigate={() => setOpen(false)}
                                        >
                                            <LuServer className='mt-0.5 size-4 text-primary' aria-hidden='true' />
                                            <div className='grid min-w-0 gap-1 wrap-anywhere'>
                                                <p className='pr-9 font-semibold group-hover:text-primary'>
                                                    {incident.title}
                                                </p>
                                                <p className='pr-9 text-xs text-muted-foreground'>{incident.name}</p>
                                                <p className='text-sm'>
                                                    {detail?.startsWith(nodePrefix)
                                                        ? detail.slice(nodePrefix.length)
                                                        : detail}
                                                </p>
                                                {Number.isFinite(date.getTime()) && (
                                                    <p className='text-xs text-muted-foreground'>
                                                        {incident.status === 'resolved' && 'Resolved · '}
                                                        <time dateTime={date.toISOString()}>
                                                            {date.toLocaleString()}
                                                        </time>
                                                    </p>
                                                )}
                                            </div>
                                        </Link>
                                        {evidence && (
                                            <div className='mt-1.5'>
                                                <AlertEvidenceBlock
                                                    evidence={evidence}
                                                    alertAt={incident.at}
                                                    historyHref={alertHistoryHref(target, local, incident.at)}
                                                    onOpenHistory={() => openAlertHistory(target, local, incident.at)}
                                                    timelineHref={
                                                        workspaceHref(user) +
                                                        '?' +
                                                        alertTimelineQuery(incident.id, incident.at, Date.now())
                                                    }
                                                />
                                            </div>
                                        )}
                                        <button
                                            type='button'
                                            className={`absolute top-1.5 right-1.5 ${iconButton}`}
                                            aria-label={`Dismiss ${incident.title} for ${incident.name}`}
                                            data-dismiss-notification=''
                                            onClick={({ currentTarget }) => {
                                                const row = currentTarget.closest('li')
                                                const adjacent = row?.nextElementSibling ?? row?.previousElementSibling
                                                const next =
                                                    adjacent?.querySelector<HTMLButtonElement>(
                                                        '[data-dismiss-notification]',
                                                    )
                                                if (document.activeElement === currentTarget)
                                                    (next ?? close.current)?.focus()
                                                void acknowledge(user, incident)
                                            }}
                                        >
                                            <LuX aria-hidden='true' />
                                        </button>
                                    </li>
                                )
                            })}
                        </ul>
                    )}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
