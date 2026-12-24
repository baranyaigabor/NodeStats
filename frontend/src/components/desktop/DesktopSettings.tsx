'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState } from 'react'
import { Collapsible } from 'radix-ui'
import { LuArrowLeft, LuChevronDown, LuChevronRight, LuChevronUp } from 'react-icons/lu'
import MetricIcon from '@/components/monitor/MetricIcon'
import { groupNames, monitor, type Tree } from '@/components/monitor/data'
import { deduplicateMonitorNodes, sameMonitorHost } from '@fullstack-starter/shared'
import { featurePin } from '@fullstack-starter/shared/workspace-panel'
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
import { ExternalLinksSection } from './ExternalLinks'
import { AlertDeliverySource } from './AlertDeliverySource'
import { AgentSettings } from './AgentSettings'
import { AlertSettings } from './AlertSettings'
import { AlertSnooze } from './AlertSnooze'
import { NotificationChannels } from './NotificationChannels'
import { EnergyTariffs } from './EnergyTariffs'
import { TrayControls } from './TrayControls'
import { withPins } from './panel-pins'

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
    const { data, isPending } = useSession()
    const user = data?.user.id
    const preferences = useDesktopPreferences(user)
    const collectorPaused = useLocalCollectionPaused(user)
    const reporting = useCollectorStatus(user)
    const [available, setAvailable] = useState(false)
    const [nodeInventory, setNodeInventory] = useState<{ account: string; nodes?: Tree['nodes']; failed?: boolean }>()
    const [localHost, setLocalHost] = useState<LocalSnapshot['node']>()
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
        const { signal } = controller
        let refresh: ReturnType<typeof setTimeout>

        async function readNodes(account: string) {
            try {
                const { nodes } = await monitor<Tree>('/tree', 'GET', undefined, signal)
                if (!signal.aborted) setNodeInventory({ account, nodes })
            } catch {
                if (!signal.aborted)
                    setNodeInventory((previous) => ({
                        account,
                        nodes: previous?.account === account ? previous.nodes : undefined,
                        failed: true,
                    }))
            } finally {
                if (!signal.aborted) {
                    refresh = setTimeout(() => void readNodes(account), 15_000)
                }
            }
        }

        void readNodes(user)
        return () => {
            controller.abort()
            clearTimeout(refresh)
        }
    }, [user])

    const inventory = nodeInventory?.account === user ? nodeInventory : undefined
    const nodes = inventory?.nodes ?? []
    const dedupedNodes = deduplicateMonitorNodes(nodes, reporting?.nodeId)
    const isLocalHostNode = (node: Tree['nodes'][number]) =>
        isDesktop && (node.id === reporting?.nodeId || (localHost ? sameMonitorHost(node, localHost) : false))
    const remoteNodes = dedupedNodes.filter((node) => !isLocalHostNode(node))
    const localNode = { id: localNodeId, name: localHost?.name ? `${localHost.name} (This machine)` : 'This machine' }
    const selectableNodes = isDesktop ? [localNode, ...remoteNodes] : remoteNodes
    const deliveryNodes = isDesktop
        ? [
              {
                  ...localNode,
                  aliases: [reporting?.nodeId, ...nodes.filter(isLocalHostNode).map(({ id }) => id)].filter(
                      (id): id is string => !!id,
                  ),
              },
              ...remoteNodes,
          ]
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
                                onChange={(pinnedNode) =>
                                    saveDesktopPreferences(
                                        user,
                                        withPins(
                                            preferences,
                                            featurePin(preferences.pinnedNodes, pinnedNode, featuredValue),
                                        ),
                                    )
                                }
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
                        {isDesktop && <TrayControls />}
                        {inventory?.failed && (
                            <p role='status' className='text-sm text-muted-foreground'>
                                Could not refresh the workspace’s nodes. Retrying…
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
                    <fieldset
                        id='notifications'
                        className='grid scroll-mt-20 gap-4 rounded-xl border border-border p-5'
                    >
                        <legend className='px-2 font-semibold'>Notifications</legend>
                        {isPending ? (
                            <p role='status' className='text-sm text-muted-foreground'>
                                Checking sign-in status…
                            </p>
                        ) : user ? (
                            <>
                                <NotificationChannels
                                    key={user}
                                    user={user}
                                    email={data?.user.email}
                                    nodes={deliveryNodes}
                                    loadingNodes={!inventory?.nodes && !inventory?.failed}
                                />
                                <section
                                    aria-labelledby='alert-rules'
                                    className='grid gap-3 border-t border-border pt-4'
                                >
                                    <h2 id='alert-rules' className='font-semibold'>
                                        Alert rules
                                    </h2>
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
                                    {(
                                        [
                                            ['cpu', 'CPU usage'],
                                            ['gpu', 'GPU usage'],
                                            ['memory', 'RAM usage'],
                                        ] as const
                                    ).map(([key, label]) => (
                                        <label key={key} className='flex items-center gap-2 text-sm'>
                                            <input
                                                className='accent-primary'
                                                type='checkbox'
                                                checked={preferences.alerts[key]}
                                                onChange={(event) =>
                                                    saveDesktopPreferences(user, {
                                                        ...preferences,
                                                        alerts: { ...preferences.alerts, [key]: event.target.checked },
                                                    })
                                                }
                                            />
                                            {label}
                                        </label>
                                    ))}
                                    <NumberStepper
                                        label='Overload threshold'
                                        value={preferences.alerts.threshold}
                                        min={50}
                                        max={100}
                                        step={1}
                                        suffix='%'
                                        disabled={
                                            !preferences.alerts.cpu &&
                                            !preferences.alerts.gpu &&
                                            !preferences.alerts.memory
                                        }
                                        onChange={(threshold) =>
                                            saveDesktopPreferences(user, {
                                                ...preferences,
                                                alerts: { ...preferences.alerts, threshold },
                                            })
                                        }
                                    />
                                    <AlertSettings
                                        rules={preferences.alerts}
                                        save={(alerts) => saveDesktopPreferences(user, { ...preferences, alerts })}
                                        nodes={deliveryNodes}
                                    />
                                    <AlertSnooze user={user} nodes={deliveryNodes} />
                                    <AlertDeliverySource user={user} rules={preferences.alerts} />
                                </section>
                            </>
                        ) : (
                            <p className='text-sm text-muted-foreground'>Log in to use this feature</p>
                        )}
                    </fieldset>
                    <fieldset id='energy' className='grid scroll-mt-20 gap-4 rounded-xl border border-border p-5'>
                        <legend className='px-2 font-semibold'>Energy cost</legend>
                        {user ? (
                            <EnergyTariffs />
                        ) : (
                            <p className='text-sm text-muted-foreground'>Log in to use this feature</p>
                        )}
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
                                    Enable Docker and Kubernetes controls for This machine and for your paired account.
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
                    <AgentSettings />
                </section>
            )}
            <ExternalLinksSection signedIn={Boolean(user)} />
        </article>
    )
}
