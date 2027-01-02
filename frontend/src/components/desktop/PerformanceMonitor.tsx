'use client'

import { Dialog } from 'radix-ui'
import { useEffect, useState } from 'react'
import { LuChevronDown, LuChevronUp, LuGauge, LuPlay, LuSquare, LuX } from 'react-icons/lu'
import { toast } from 'sonner'
import MetricIcon from '@/components/monitor/MetricIcon'
import type { Group } from '@/components/monitor/data'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import {
    desktopPlatform,
    overlayLayouts,
    overlayMetrics,
    overlayOpacities,
    overlayPositions,
    overlayScopes,
    overlaySizes,
    publishOverlayStatus,
    saveDesktopPreferences,
    setLocalCollectionPaused,
    useDesktopPreferences,
    useLocalCollectionPaused,
    useOverlayStatus,
    type OverlayMetric,
    type OverlayScope,
    type OverlaySettings,
} from '@/lib/native/desktop'
import { useSession } from '@/lib/use-session'

const metricLabels: Record<OverlayMetric, string> = {
    fps: 'FPS',
    cpu: 'CPU usage',
    gpu: 'GPU usage',
    memory: 'RAM usage',
    memoryUsed: 'RAM used',
    temperature: 'Temperature',
    power: 'Power',
    network: 'Network',
    displayHz: 'Display refresh rate',
    frametime: 'Frame time',
    low1: '1% low FPS',
    low01: '0.1% low FPS',
}
const metricIcons: Record<OverlayMetric, Group> = {
    fps: 'gpu',
    cpu: 'cpu',
    gpu: 'gpu',
    memory: 'memory',
    memoryUsed: 'memory',
    temperature: 'temperature',
    power: 'power',
    network: 'network',
    displayHz: 'gpu',
    frametime: 'gpu',
    low1: 'gpu',
    low01: 'gpu',
}
const frameStatistics: readonly OverlayMetric[] = ['frametime', 'low1', 'low01']
const appScopedMetrics: readonly OverlayMetric[] = ['cpu', 'memory', 'memoryUsed', 'fps']
const scopeOptionLabels: Record<OverlayScope, string> = {
    system: 'System',
    app: 'Selected app',
}
const scopeOptionHints: Record<OverlayScope, string> = {
    system: 'Whole machine (all apps & processes)',
    app: 'Selected app & its helper processes',
}
const metricScopeHint = (metric: OverlayMetric, platformName?: string) => {
    if (appScopedMetrics.includes(metric)) return 'App'
    if (metric === 'gpu' && platformName === 'darwin') return 'System (macOS)'
    if (metric === 'temperature' || metric === 'power' || metric === 'network' || metric === 'gpu') return 'System'
    return undefined
}
const label = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replace('-', ' ')
const applicationLabel = (id: string, platform?: string) =>
    (id.startsWith('wayland:') ? id.slice('wayland:'.length).split('.').at(-1) : undefined) ??
    (platform === 'linux' ? id.split('#').at(1) : undefined) ??
    id
        .replace(/^class:/, '')
        .split(/[\\/]/)
        .at(-1) ??
    id

export default function PerformanceMonitor({
    open,
    onOpenChange,
}: {
    open: boolean
    onOpenChange: (open: boolean) => void
}) {
    const { data } = useSession()
    const user = data?.user.id
    const preferences = useDesktopPreferences(user)
    const collectorPaused = useLocalCollectionPaused(user)
    const status = useOverlayStatus()
    const [pending, setPending] = useState(false)
    const platform = desktopPlatform()
    const [applications, setApplications] = useState<Record<string, string>>({})
    useEffect(() => {
        if (!open || !platform?.listOverlayApplications) return
        let active = true
        const refresh = () =>
            platform.listOverlayApplications!()
                .then((apps) => {
                    if (active) setApplications(apps)
                })
                .catch(() => {
                    if (active) toast.error('Could not list open applications.')
                })
        void refresh()
        window.addEventListener('focus', refresh)
        return () => {
            active = false
            window.removeEventListener('focus', refresh)
        }
    }, [open, platform])
    const outdated = !platform?.launchOverlay || !platform.stopOverlay
    const running = status?.running === true
    const supportedMetrics =
        platform?.platform === 'darwin'
            ? overlayMetrics.filter((metric) => !frameStatistics.includes(metric))
            : overlayMetrics
    const enabled = preferences.overlay.metrics.filter((metric) => supportedMetrics.includes(metric))
    const settings: OverlaySettings = { ...preferences.overlay, metrics: enabled }
    const rows = [...enabled, ...supportedMetrics.filter((metric) => !enabled.includes(metric))]
    const selectedApp = settings.application
    const selectedAppName = selectedApp
        ? (applications[selectedApp] ?? applicationLabel(selectedApp, platform?.platform))
        : undefined

    const [screenAccess, setScreenAccess] = useState<boolean>()
    const [asking, setAsking] = useState(false)
    const checkAccess =
        open && enabled.includes('fps') && platform?.platform === 'darwin' && !!platform.overlayScreenAccess
    useEffect(() => {
        if (!checkAccess) return
        let active = true
        const check = () =>
            platform
                ?.overlayScreenAccess?.('check')
                .then((allowed) => {
                    if (active) setScreenAccess(allowed)
                })
                .catch(() => {
                    if (active) setScreenAccess(undefined)
                })
        void check()
        window.addEventListener('focus', check)
        return () => {
            active = false
            window.removeEventListener('focus', check)
        }
    }, [checkAccess, platform])

    async function requestAccess() {
        setAsking(true)
        try {
            setScreenAccess(await platform?.overlayScreenAccess?.('request'))
        } catch {
            toast.error('Could not request Screen Recording access. Open System Settings to enable it.')
        } finally {
            setAsking(false)
        }
    }

    function update(next: Partial<OverlaySettings>) {
        const overlay = { ...settings, ...next }
        saveDesktopPreferences(user, { ...preferences, overlay })
        if (platform?.configureOverlay)
            void platform
                .configureOverlay(overlay)
                .catch(() => toast.error('Could not update the Performance Monitor.'))
    }

    async function toggle() {
        if (!platform?.launchOverlay || !platform.stopOverlay) return
        setPending(true)
        try {
            publishOverlayStatus(running ? await platform.stopOverlay() : await platform.launchOverlay(settings))
        } catch {
            toast.error(
                running ? 'Could not stop the Performance Monitor.' : 'Could not launch the Performance Monitor.',
            )
        } finally {
            setPending(false)
        }
    }

    return (
        <Dialog.Root open={open} onOpenChange={onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content className='sheet overlay-sheet'>
                    <div className='sheet-head'>
                        <div className='sheet-head-title'>
                            <span className='sheet-icon'>
                                <LuGauge />
                            </span>
                            <Dialog.Title>Performance Monitor</Dialog.Title>
                        </div>
                        <Dialog.Close asChild>
                            <button className='icon-btn' aria-label='Close'>
                                <LuX />
                            </button>
                        </Dialog.Close>
                    </div>
                    <Dialog.Description>
                        Shows live system stats in a floating overlay over your apps without blocking clicks.
                    </Dialog.Description>
                    <div className='mt-5 grid gap-4'>
                        {platform?.listOverlayApplications &&
                            (status?.applicationTargeting !== false || selectedApp) && (
                                <label className='grid gap-2 text-sm'>
                                    Show overlay over
                                    <select
                                        className='rounded-md border border-border bg-background px-3 py-2'
                                        value={settings.application ?? ''}
                                        onChange={(event) => update({ application: event.target.value || undefined })}
                                    >
                                        <option value=''>All applications</option>
                                        {selectedApp && !applications[selectedApp] && (
                                            <option
                                                value={selectedApp}
                                                disabled={status?.applicationTargeting === false}
                                            >
                                                {selectedAppName}{' '}
                                                {status?.applicationTargeting === false ? '(unavailable)' : '(closed)'}
                                            </option>
                                        )}
                                        {Object.entries(applications)
                                            .sort((a, b) => a[1].localeCompare(b[1]))
                                            .map(([id, name]) => (
                                                <option key={id} value={id}>
                                                    {name}
                                                </option>
                                            ))}
                                    </select>
                                    {selectedApp && status?.applicationTargeting !== false && (
                                        <span className='text-xs text-muted-foreground'>
                                            Switch to {selectedAppName} to see the HUD, or choose All applications.
                                        </span>
                                    )}
                                </label>
                            )}
                        {selectedApp && status?.applicationTargeting !== false && (
                            <div className='grid gap-2 text-sm' role='group' aria-label='Metric scope'>
                                <span className='font-medium'>Metric scope</span>
                                <div className='grid grid-cols-2 gap-1 rounded-md border border-border bg-muted/40 p-1'>
                                    {overlayScopes.map((scope) => {
                                        const active = settings.metricScope === scope
                                        return (
                                            <button
                                                key={scope}
                                                type='button'
                                                aria-pressed={active}
                                                className={
                                                    'rounded-sm px-3 py-1.5 text-xs font-medium transition-colors ' +
                                                    (active
                                                        ? 'bg-background text-foreground shadow-sm'
                                                        : 'text-muted-foreground hover:text-foreground')
                                                }
                                                onClick={() => update({ metricScope: scope })}
                                            >
                                                {scopeOptionLabels[scope]}
                                            </button>
                                        )
                                    })}
                                </div>
                                <span className='text-xs text-muted-foreground'>
                                    {scopeOptionHints[settings.metricScope]}
                                </span>
                            </div>
                        )}
                        {status?.nativeWayland && status.applicationTargeting === false && (
                            <p className='text-xs text-muted-foreground'>
                                {selectedApp
                                    ? 'Choose All applications to launch the HUD on this Wayland compositor.'
                                    : 'This Wayland compositor supports the HUD in All applications mode.'}
                            </p>
                        )}
                        {status?.nativeWayland && enabled.includes('fps') && (
                            <p className='text-xs text-muted-foreground'>
                                FPS is available for supported XWayland apps. Native Wayland apps show a blank FPS
                                reading.
                            </p>
                        )}
                        {checkAccess && screenAccess !== true && (
                            <section
                                className='grid gap-2 rounded-md border border-border p-3 text-sm'
                                aria-label='FPS permission'
                            >
                                <strong>Screen Recording access for FPS</strong>
                                <span>
                                    Allow NodeStats to estimate FPS from window frames. The overlay marks these readings
                                    as FPS~. Hardware metrics and FPS from Metal HUD logging work without this
                                    permission.
                                </span>
                                <div className='flex flex-wrap gap-2'>
                                    <Button
                                        type='button'
                                        variant='outline'
                                        size='sm'
                                        disabled={asking}
                                        onClick={() => void requestAccess()}
                                    >
                                        {asking ? 'Requesting…' : 'Request access'}
                                    </Button>
                                    <Button
                                        type='button'
                                        variant='outline'
                                        size='sm'
                                        onClick={() =>
                                            void platform
                                                ?.overlayScreenAccess?.('settings')
                                                .catch(() =>
                                                    toast.error(
                                                        'Open Privacy & Security → Screen & System Audio Recording in System Settings.',
                                                    ),
                                                )
                                        }
                                    >
                                        Open System Settings
                                    </Button>
                                </div>
                            </section>
                        )}
                        <div className='grid gap-2'>
                            <h3 className='text-sm font-medium'>Metrics</h3>
                            <ul className='overlay-metrics divide-y divide-border rounded-md border border-border'>
                                {rows.map((metric, index) => {
                                    const active = index < enabled.length
                                    const name = metricLabels[metric]
                                    return (
                                        <li key={metric} className='flex items-center justify-between gap-2 px-3 py-1'>
                                            <label className='flex min-h-8 grow items-center gap-2 text-sm'>
                                                <input
                                                    className='accent-primary'
                                                    type='checkbox'
                                                    checked={active}
                                                    onChange={(event) =>
                                                        update({
                                                            metrics: event.target.checked
                                                                ? [...enabled, metric]
                                                                : enabled.filter((item) => item !== metric),
                                                        })
                                                    }
                                                />
                                                <MetricIcon group={metricIcons[metric]} compact />
                                                {name}
                                                {settings.metricScope === 'app' &&
                                                    selectedApp &&
                                                    status?.applicationTargeting !== false &&
                                                    metricScopeHint(metric, platform?.platform) && (
                                                        <span className='text-xs text-muted-foreground'>
                                                            {metricScopeHint(metric, platform?.platform)}
                                                        </span>
                                                    )}
                                            </label>
                                            {active && (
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
                                                                disabled={target < 0 || target >= enabled.length}
                                                                onClick={() => {
                                                                    const metrics = [...enabled]
                                                                    metrics.splice(index, 1)
                                                                    metrics.splice(target, 0, metric)
                                                                    update({ metrics })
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
                        <div className='grid gap-3 sm:grid-cols-2'>
                            <Combobox
                                label='HUD size'
                                value={settings.size}
                                options={overlaySizes.map((size) => ({ value: size, label: size }))}
                                onChange={(size) => update({ size })}
                            />
                            <Combobox
                                label='Position'
                                value={settings.position}
                                options={overlayPositions
                                    .filter(
                                        (position) => position !== 'above-taskbar' || platform?.platform === 'win32',
                                    )
                                    .map((position) => ({
                                        value: position,
                                        label: label(position),
                                    }))}
                                onChange={(position) => update({ position })}
                            />
                            <Combobox
                                label='Layout'
                                value={settings.layout}
                                options={overlayLayouts.map((layout) => ({ value: layout, label: label(layout) }))}
                                onChange={(layout) => update({ layout })}
                            />
                            <Combobox
                                label='Opacity'
                                value={settings.opacity}
                                options={overlayOpacities.map((opacity) => ({ value: opacity, label: `${opacity}%` }))}
                                onChange={(opacity) => update({ opacity })}
                            />
                        </div>
                        <label className='flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm'>
                            <span className='grid gap-0.5'>
                                <span className='font-medium'>Show graphs</span>
                                <span className='text-xs text-muted-foreground'>
                                    Display compact sparklines next to each metric.
                                </span>
                            </span>
                            <input
                                className='accent-primary'
                                type='checkbox'
                                checked={settings.graphs}
                                onChange={(event) => update({ graphs: event.target.checked })}
                            />
                        </label>
                        {(collectorPaused || status?.collecting === false) && (
                            <div className='flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm'>
                                <span className='text-muted-foreground'>Local metric collection is paused.</span>
                                <Button
                                    type='button'
                                    variant='outline'
                                    size='sm'
                                    onClick={() => {
                                        setLocalCollectionPaused(false)
                                        void platform?.setLocalCollection(true).catch(() => undefined)
                                    }}
                                >
                                    Resume collection
                                </Button>
                            </div>
                        )}
                        {outdated ? (
                            <div role='status' className='text-sm text-muted-foreground'>
                                Update NodeStats Desktop to use the Performance Monitor.
                            </div>
                        ) : status?.supported === false ? (
                            <div role='status' className='text-sm text-muted-foreground'>
                                The Performance Monitor is not available on this system.
                            </div>
                        ) : (
                            !running &&
                            enabled.length === 0 && (
                                <div role='status' className='text-sm text-muted-foreground'>
                                    Choose at least one metric to launch the HUD.
                                </div>
                            )
                        )}
                        {status?.error && (
                            <p role='alert' className='inline-error'>
                                {status.error}
                            </p>
                        )}
                        <div className='grid gap-2'>
                            {running && (
                                <span className='flex items-center gap-2 text-xs text-muted-foreground'>
                                    <i className='status-dot online' aria-hidden='true' />
                                    {enabled.length === 0
                                        ? 'Choose a metric to see the HUD.'
                                        : platform?.platform === 'win32'
                                          ? 'HUD running. If a game covers it, choose Borderless or Windowed in the game’s display settings.'
                                          : platform?.platform === 'linux' && !status?.nativeWayland
                                            ? 'HUD running. If a fullscreen app covers it, try windowed mode.'
                                            : 'The HUD is running. Changes apply right away.'}
                                </span>
                            )}
                            <button
                                type='button'
                                className={'primary-btn' + (running ? ' overlay-stop' : '')}
                                disabled={
                                    pending ||
                                    outdated ||
                                    (!running &&
                                        (status?.supported === false ||
                                            enabled.length === 0 ||
                                            (status?.applicationTargeting === false && !!selectedApp)))
                                }
                                onClick={() => void toggle()}
                            >
                                {running ? <LuSquare aria-hidden='true' /> : <LuPlay aria-hidden='true' />}
                                {pending ? (running ? 'Stopping…' : 'Launching…') : running ? 'Stop' : 'Launch'}
                            </button>
                        </div>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
