'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState } from 'react'
import { Collapsible } from 'radix-ui'
import { LuArrowLeft, LuChevronDown, LuChevronRight, LuChevronUp } from 'react-icons/lu'
import MetricIcon from '@/components/monitor/MetricIcon'
import { groupNames, monitor, type Tree } from '@/components/monitor/data'
import { deduplicateMonitorNodes, sameMonitorHost } from '@fullstack-starter/shared'
import {
    desktopPlatform,
    hudFontSizes,
    hudSizes,
    localNodeId,
    saveDesktopPreferences,
    setLocalCollectionPaused,
    useLocalCollectionPaused,
    trayMetrics,
    useDesktopPreferences,
    useCollectorStatus,
    type LocalSnapshot,
} from '@/lib/native/desktop'
import { isDesktop } from '@/lib/native/platform'
import { useSession } from '@/lib/use-session'
import { workspaceHref } from '@/lib/auth-redirect'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { NumberStepper } from '@/components/ui/number-stepper'
import { toast } from 'sonner'
import { OpenSourceSection, WebAppSection } from './ExternalLinks'
import { AlertSettings } from './AlertSettings'
import { testWebAlert } from './web-alerts'

function SettingsBackLink() {
    const from = useSearchParams().get('from')
    const userId = useSession().data?.user.id
    const destination = from === 'profile' ? 'Profile' : from === 'downloads' ? 'Downloads' : 'Workspace'
    const href = destination === 'Workspace' ? workspaceHref(userId) : '/' + destination.toLowerCase()

    return (
        <Button asChild size='icon' variant='outline'>
            <Link href={href} replace aria-label={`Back to ${destination}`} title={`Back to ${destination}`}>
                <LuArrowLeft aria-hidden='true' />
            </Link>
        </Button>
    )
}

export default function DesktopSettings() {
    const { data } = useSession()
    const user = data?.user.id
    const preferences = useDesktopPreferences(user)
    const collectorPaused = useLocalCollectionPaused(user)
    const reporting = useCollectorStatus(user)
    const [available, setAvailable] = useState(false)
    const [nodes, setNodes] = useState<Tree['nodes']>([])
    const [localHost, setLocalHost] = useState<LocalSnapshot['node']>()
    const [error, setError] = useState('')
    const [shortcutUnavailable, setShortcutUnavailable] = useState(false)
    const { shortcut } = preferences

    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform) return
        let active = true
        void platform
            .localSnapshot()
            .then((snapshot) => {
                if (active) setLocalHost(snapshot.node)
            })
            .catch(() => undefined)
        return () => {
            active = false
        }
    }, [])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform || !shortcut) return
        let active = true
        void platform
            .setShortcut(true)
            .then((registered) => {
                if (active) setShortcutUnavailable(!registered)
            })
            .catch(() => {
                if (active) setShortcutUnavailable(true)
            })
        return () => {
            active = false
        }
    }, [shortcut])

    useEffect(() => setAvailable(Boolean(desktopPlatform())), [])
    useEffect(() => {
        if (!user) return
        const controller = new AbortController()
        void monitor<Tree>('/tree', 'GET', undefined, controller.signal)
            .then(({ nodes }) => {
                if (!controller.signal.aborted) setNodes(nodes)
            })
            .catch(() => {
                if (!controller.signal.aborted) setError('Could not load nodes. Reopen settings to retry.')
            })
        return () => controller.abort()
    }, [user])

    const dedupedNodes = deduplicateMonitorNodes(nodes, reporting?.nodeId)
    const isLocalHostNode = (node: Tree['nodes'][number]) =>
        isDesktop && (node.id === reporting?.nodeId || (localHost ? sameMonitorHost(node, localHost) : false))
    const remoteNodes = dedupedNodes.filter((node) => !isLocalHostNode(node))
    const selectableNodes = isDesktop
        ? [{ id: localNodeId, name: `${localHost?.name || 'This machine'} (This machine)` }, ...remoteNodes]
        : remoteNodes
    const featuredValue = remoteNodes.some((node) => node.id === preferences.pinnedNode) ? preferences.pinnedNode : ''

    return (
        <article className='mx-auto grid max-w-2xl gap-7 px-5 py-8'>
            <header className='flex items-center gap-3'>
                <Suspense>
                    <SettingsBackLink />
                </Suspense>
                <h1 className='text-2xl font-semibold'>Settings</h1>
            </header>
            {(user || isDesktop) && (
                <>
                    <fieldset className='grid gap-3 rounded-xl border border-border p-5'>
                        <legend className='px-2 font-semibold'>
                            {isDesktop ? 'Menu bar and tray' : 'Quick panel'}
                        </legend>
                        {user && (
                            <Combobox
                                label='Featured node'
                                value={featuredValue}
                                options={[
                                    {
                                        value: '',
                                        label: isDesktop
                                            ? `${localHost?.name || 'This machine'} (This machine)`
                                            : 'First node in workspace',
                                    },
                                    ...remoteNodes.map(({ id, name }) => ({ value: id, label: name })),
                                ]}
                                onChange={(pinnedNode) => saveDesktopPreferences(user, { ...preferences, pinnedNode })}
                            />
                        )}
                        <div className='grid gap-2'>
                            <h2 className='text-sm font-medium'>Metrics</h2>
                            <p className='text-sm text-muted-foreground'>
                                Choose which metrics to show and set their display order.
                            </p>
                            <ul className='divide-y divide-border rounded-md border border-border'>
                                {[
                                    ...preferences.metrics,
                                    ...trayMetrics.filter((metric) => !preferences.metrics.includes(metric)),
                                ].map((metric, index) => {
                                    const enabled = index < preferences.metrics.length
                                    const name = metric === 'memory' ? 'RAM' : groupNames[metric]
                                    return (
                                        <li key={metric} className='flex items-center justify-between gap-2 px-3 py-1'>
                                            <label className='flex min-h-8 grow items-center gap-2 text-sm'>
                                                <input
                                                    className='accent-primary'
                                                    type='checkbox'
                                                    checked={enabled}
                                                    onChange={(event) => {
                                                        const metrics = event.target.checked
                                                            ? [...preferences.metrics, metric]
                                                            : preferences.metrics.filter((item) => item !== metric)
                                                        saveDesktopPreferences(user, { ...preferences, metrics })
                                                    }}
                                                />
                                                <MetricIcon group={metric} compact />
                                                {name}
                                            </label>
                                            {enabled && (
                                                <div className='flex gap-1'>
                                                    {([-1, 1] as const).map((step) => {
                                                        const Icon = step < 0 ? LuChevronUp : LuChevronDown
                                                        const target = index + step
                                                        return (
                                                            <Button
                                                                key={step}
                                                                type='button'
                                                                variant='ghost'
                                                                size='icon-sm'
                                                                aria-label={`Move ${name} ${step < 0 ? 'up' : 'down'}`}
                                                                disabled={
                                                                    target < 0 || target >= preferences.metrics.length
                                                                }
                                                                onClick={() => {
                                                                    const metrics = [...preferences.metrics]
                                                                    metrics.splice(index, 1)
                                                                    metrics.splice(target, 0, metric)
                                                                    saveDesktopPreferences(user, {
                                                                        ...preferences,
                                                                        metrics,
                                                                    })
                                                                }}
                                                            >
                                                                <Icon aria-hidden='true' />
                                                            </Button>
                                                        )
                                                    })}
                                                </div>
                                            )}
                                        </li>
                                    )
                                })}
                            </ul>
                        </div>
                        {user && selectableNodes.length > 0 && (
                            <Collapsible.Root className='text-sm'>
                                <Collapsible.Trigger className='favorite-nodes-toggle inline-flex items-center gap-1'>
                                    <LuChevronRight aria-hidden='true' /> Favorite nodes
                                </Collapsible.Trigger>
                                <Collapsible.Content className='motion-collapse'>
                                    <div className='mt-3 grid max-h-52 gap-2 overflow-y-auto'>
                                        {selectableNodes.map((node) => (
                                            <label className='flex items-center gap-2' key={node.id}>
                                                <input
                                                    className='accent-primary'
                                                    type='checkbox'
                                                    checked={
                                                        preferences.favorites.includes(node.id) ||
                                                        (node.id === localNodeId &&
                                                            dedupedNodes.some(
                                                                (candidate) =>
                                                                    isLocalHostNode(candidate) &&
                                                                    preferences.favorites.includes(candidate.id),
                                                            ))
                                                    }
                                                    onChange={(event) => {
                                                        const cleaned =
                                                            node.id === localNodeId
                                                                ? preferences.favorites.filter(
                                                                      (id) =>
                                                                          id !== localNodeId &&
                                                                          !dedupedNodes.some(
                                                                              (candidate) =>
                                                                                  isLocalHostNode(candidate) &&
                                                                                  candidate.id === id,
                                                                          ),
                                                                  )
                                                                : preferences.favorites.filter((id) => id !== node.id)
                                                        const favorites = event.target.checked
                                                            ? [...cleaned, node.id]
                                                            : cleaned
                                                        saveDesktopPreferences(user, { ...preferences, favorites })
                                                    }}
                                                />
                                                {node.name}
                                            </label>
                                        ))}
                                    </div>
                                </Collapsible.Content>
                            </Collapsible.Root>
                        )}
                        <label className='flex flex-wrap items-center gap-2 text-sm'>
                            <input
                                className='accent-primary'
                                type='checkbox'
                                checked={shortcut}
                                onChange={(event) =>
                                    saveDesktopPreferences(user, { ...preferences, shortcut: event.target.checked })
                                }
                            />
                            Open the quick panel with
                            <kbd>
                                {desktopPlatform()?.platform === 'darwin' ||
                                (!isDesktop && typeof navigator !== 'undefined' && /Mac/.test(navigator.platform))
                                    ? '⌘ Shift N'
                                    : 'Ctrl Shift N'}
                            </kbd>
                        </label>
                        {shortcut && shortcutUnavailable && (
                            <p role='status' className='text-sm'>
                                The system could not register this shortcut.
                            </p>
                        )}
                        {user && error && (
                            <p role='alert' className='text-sm'>
                                {error}
                            </p>
                        )}
                    </fieldset>
                    <fieldset className='grid gap-3 rounded-xl border border-border p-5'>
                        <legend className='px-2 font-semibold'>Quick panel appearance</legend>
                        <div className='grid gap-3 sm:grid-cols-2'>
                            <Combobox
                                label='HUD size'
                                value={preferences.hudSize}
                                options={hudSizes.map((size) => ({ value: size, label: size }))}
                                onChange={(hudSize) => saveDesktopPreferences(user, { ...preferences, hudSize })}
                            />
                            <Combobox
                                label='Font size'
                                value={preferences.hudFontSize}
                                options={hudFontSizes.map((size) => ({ value: size, label: `${size} px` }))}
                                onChange={(hudFontSize) =>
                                    saveDesktopPreferences(user, { ...preferences, hudFontSize })
                                }
                            />
                        </div>
                    </fieldset>
                    <fieldset className='grid gap-3 rounded-xl border border-border p-5'>
                        <legend className='px-2 font-semibold'>Notifications</legend>
                        {!isDesktop && (
                            <p className='text-sm text-muted-foreground'>
                                Use the test notification to allow system alerts. NodeStats shows alerts in this tab if
                                system notifications are unavailable.
                            </p>
                        )}
                        <label className='flex items-center gap-2 text-sm'>
                            <input
                                className='accent-primary'
                                type='checkbox'
                                checked={preferences.alerts.offline}
                                onChange={(event) =>
                                    saveDesktopPreferences(user, {
                                        ...preferences,
                                        alerts: { ...preferences.alerts, offline: event.target.checked },
                                    })
                                }
                            />
                            A node goes offline
                        </label>
                        <label className='flex items-center gap-2 text-sm'>
                            <input
                                className='accent-primary'
                                type='checkbox'
                                checked={preferences.alerts.overload}
                                onChange={(event) =>
                                    saveDesktopPreferences(user, {
                                        ...preferences,
                                        alerts: { ...preferences.alerts, overload: event.target.checked },
                                    })
                                }
                            />
                            CPU, GPU or RAM stays at or above the overload threshold
                        </label>
                        <NumberStepper
                            label='Overload threshold'
                            value={preferences.alerts.threshold}
                            min={50}
                            max={100}
                            step={1}
                            suffix='%'
                            disabled={!preferences.alerts.overload}
                            onChange={(threshold) =>
                                saveDesktopPreferences(user, {
                                    ...preferences,
                                    alerts: { ...preferences.alerts, threshold },
                                })
                            }
                        />
                        <AlertSettings
                            user={user}
                            rules={preferences.alerts}
                            nodes={selectableNodes}
                            save={(alerts) => saveDesktopPreferences(user, { ...preferences, alerts })}
                        />
                        <Button
                            className='w-fit'
                            type='button'
                            variant='outline'
                            onClick={() => {
                                if (!isDesktop) {
                                    void testWebAlert()
                                    return
                                }
                                void desktopPlatform()
                                    ?.testNotification()
                                    .then((supported) => {
                                        if (!supported)
                                            toast.error('Desktop notifications are unavailable on this system.')
                                    })
                                    .catch(() => toast.error('Could not request a desktop notification.'))
                            }}
                        >
                            Send test notification
                        </Button>
                    </fieldset>
                </>
            )}
            <Link className='back-link w-fit' href='/downloads'>
                Get the NodeStats client
            </Link>
            {isDesktop && available && (
                <section className='grid gap-3 rounded-xl border border-border p-5'>
                    <h2 className='font-semibold'>This machine</h2>
                    <label className='flex items-center gap-2 text-sm'>
                        <input
                            type='checkbox'
                            className='accent-primary'
                            checked={!collectorPaused}
                            onChange={(event) => setLocalCollectionPaused(!event.target.checked)}
                        />
                        Collect metrics while NodeStats is running
                    </label>
                    {user && (
                        <label className='flex items-start gap-2 text-sm'>
                            <input
                                type='checkbox'
                                className='mt-1 accent-primary'
                                checked={preferences.taskManagement}
                                onChange={(event) =>
                                    saveDesktopPreferences(user, {
                                        ...preferences,
                                        taskManagement: event.target.checked,
                                    })
                                }
                            />
                            <span>
                                Enable remote Task Manager
                                <small className='block text-muted-foreground'>
                                    Share process names and usage with this account and allow it to force quit eligible
                                    processes.
                                </small>
                            </span>
                        </label>
                    )}
                    {user && (
                        <label className='flex items-start gap-2 text-sm'>
                            <input
                                type='checkbox'
                                className='mt-1 accent-primary'
                                checked={preferences.workloadManagement}
                                onChange={(event) =>
                                    saveDesktopPreferences(user, {
                                        ...preferences,
                                        workloadManagement: event.target.checked,
                                    })
                                }
                            />
                            <span>
                                Enable remote workload controls
                                <small className='block text-muted-foreground'>
                                    Let this account start, stop, restart, and read recent Docker and Kubernetes logs on
                                    this host.
                                </small>
                            </span>
                        </label>
                    )}
                    {user && !collectorPaused && reporting?.status === 'error' && (
                        <div className='flex flex-wrap items-center gap-2'>
                            <p className='text-sm text-muted-foreground'>Account reporting is unavailable.</p>
                            <Button
                                type='button'
                                variant='outline'
                                onClick={() => {
                                    void desktopPlatform()
                                        ?.syncCollector(
                                            user,
                                            true,
                                            preferences.taskManagement,
                                            preferences.workloadManagement,
                                        )
                                        .catch(() => undefined)
                                }}
                            >
                                Retry reporting
                            </Button>
                        </div>
                    )}
                </section>
            )}
            <WebAppSection signedIn={Boolean(user)} />
            <OpenSourceSection />
        </article>
    )
}
