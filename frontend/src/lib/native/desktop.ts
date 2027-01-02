'use client'

import { useEffect, useSyncExternalStore, useState } from 'react'

import {
    MONITOR_REFRESH_MAX_MS,
    MONITOR_REFRESH_MIN_MS,
    sameMonitorHost,
    type CleanupChoiceInput,
    type CleanupChoiceRecordResult,
    type CleanupInventoryChange,
    type CleanupItemStatus,
    type CleanupJobMode,
    type CleanupJobStatus,
    type CleanupPinSuggestion,
    type CleanupProtectedItem,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupRegretEntry,
    type CleanupResourceKind,
    type CleanupRiskLevel,
    type MonitorLive,
    type MonitorNode,
    type MonitorSeries,
    type MonitorTasks,
    type MonitorTaskTarget,
    type ProcessActionArgs,
    type ProcessDetails,
    type ProcessHistoryResponse,
    type StartupItemAction,
    type StartupItemActionResult,
    type WorkloadActions,
    type WorkloadOperation,
} from '@fullstack-starter/shared'
import {
    alertDefaults,
    migratePins,
    normalizeAlertPreferences,
    type ActiveAlert,
    type AlertNode,
    type AlertTransition,
    type DetailNotice,
    type PanelDetails,
} from '@fullstack-starter/shared/workspace-panel'
import type { PrometheusAlert, PrometheusAlertRequest } from '@fullstack-starter/shared/prometheus-alerts'
import type { AgentSettingsBridge } from './agent-settings'
import { isDesktop } from './platform'
export const utilizationMetrics = ['cpu', 'gpu', 'memory'] as const
export const extraTrayMetrics = ['network', 'power', 'temperature', 'storage', 'system'] as const
export const trayMetrics = [...utilizationMetrics, ...extraTrayMetrics] as const
export type TrayMetric = (typeof trayMetrics)[number]
export type TrayNode = {
    workloads?: AlertNode['workloads']
    id: string
    name: string
    favorite: boolean
    refreshIntervalMs?: number | null
    sampleAt: string | null
    status: 'Live' | 'Offline' | 'Paired'
    /** Last time the node reported, used for the `Offline · Xm ago` text of the quick panel. */
    lastSeen?: string | null
    /** Whether the Task Manager can list and quit processes on this node. */
    taskManager?: boolean
    values: Record<(typeof utilizationMetrics)[number], number | null>
    readings?: AlertNode['readings']
    /** Alertable checks of the local `hardwareHealth` section, present on this machine only. */
    health?: AlertNode['health']
}
export const hudSizes = ['Compact', 'Standard', 'Large'] as const
export const hudFontSizes = [11, 13, 16, 18] as const

export const overlayMetrics = [
    'fps',
    'cpu',
    'gpu',
    'memory',
    'memoryUsed',
    'network',
    'temperature',
    'power',
    'displayHz',
    'frametime',
    'low1',
    'low01',
] as const
export const overlayPositions = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'above-taskbar'] as const
export type OverlayPosition = (typeof overlayPositions)[number]
export const overlaySizes = hudSizes
export const overlayColors = ['green', 'white', 'yellow', 'cyan', 'orange'] as const
export const overlayLayouts = ['vertical', 'horizontal'] as const
export const overlayScopes = ['system', 'app'] as const
export type OverlayScope = (typeof overlayScopes)[number]
export const overlayOpacities = [30, 40, 50, 60, 70, 80, 90, 100] as const
export type OverlayMetric = (typeof overlayMetrics)[number]
export type OverlaySettings = {
    application?: string
    metrics: OverlayMetric[]
    position: OverlayPosition
    size: (typeof overlaySizes)[number]
    color: (typeof overlayColors)[number]
    layout: (typeof overlayLayouts)[number]
    /** Percent, 30 to 100 in steps of 10. */
    opacity: number
    graphs: boolean
    metricScope: OverlayScope
}
export type OverlayStatus = {
    running: boolean
    supported: boolean
    collecting?: boolean
    nativeWayland?: boolean
    applicationTargeting?: boolean
    /** Position stored by the desktop shell, which the tray menu can change without the settings dialog. */
    position?: OverlayPosition
    /** False until the desktop shell has stored a Performance Monitor preference. */
    configured?: boolean
    error?: string
}
export type TrayHost = 'available' | 'missing' | 'unknown' | 'not-applicable'
export type TrayStatus = {
    /** False when the system tray icon could not be created or no tray host is running. */
    iconVisible: boolean
    host: TrayHost
}
const defaultOverlay: OverlaySettings = {
    metrics: ['fps', 'cpu', 'gpu', 'memory', 'temperature'],
    position: 'top-left',
    size: 'Standard',
    color: 'green',
    layout: 'vertical',
    opacity: 80,
    graphs: false,
    metricScope: 'system',
}
const pick = <T extends string>(options: readonly T[], value: unknown, fallback: T) =>
    options.find((option) => option === value) ?? fallback
export function normalizeOverlayOpacity(value: unknown) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.max(30, Math.min(100, Math.round(value / 10) * 10))
        : defaultOverlay.opacity
}
export function normalizeOverlay(value: unknown): OverlaySettings {
    if (!value || typeof value !== 'object') return { ...defaultOverlay, metrics: [...defaultOverlay.metrics] }
    const saved = value as Partial<Record<keyof OverlaySettings, unknown>>
    return {
        ...(typeof saved.application === 'string' && saved.application ? { application: saved.application } : {}),
        metrics: Array.isArray(saved.metrics)
            ? [...new Set(saved.metrics.filter((metric): metric is OverlayMetric => overlayMetrics.includes(metric)))]
            : [...defaultOverlay.metrics],
        position: pick(overlayPositions, saved.position, defaultOverlay.position),
        size: pick(overlaySizes, saved.size, defaultOverlay.size),
        color: pick(overlayColors, saved.color, defaultOverlay.color),
        layout: pick(overlayLayouts, saved.layout, defaultOverlay.layout),
        opacity: normalizeOverlayOpacity(saved.opacity),
        graphs: saved.graphs === true,
        metricScope: pick(overlayScopes, saved.metricScope, defaultOverlay.metricScope),
    }
}

export type TrayState = {
    hudSize?: DesktopPreferences['hudSize']
    hudFontSize?: DesktopPreferences['hudFontSize']
    signedIn: boolean
    account?: string
    alerts?: DesktopPreferences['alerts']
    phase?: 'loading' | 'ready' | 'error'
    nodes?: TrayNode[]
    metrics?: readonly TrayMetric[]
    /** Ordered ids of the pinned nodes, at most three. */
    pins?: readonly string[]
    /** Alerts that are firing right now, supplied by an `ActiveAlertsSource`. */
    activeAlerts?: readonly ActiveAlert[]
    /** Whether the footer can snooze alerts. */
    snooze?: { available: boolean; notice?: DetailNotice }
}

/** Request sent by the quick panel that the workspace window has to carry out. */
export type PanelIntent =
    | { kind: 'details'; nodeId: string | null }
    | { kind: 'kill'; nodeId: string; pid: number; started: string }
    | { kind: 'restart'; nodeId: string; target: string }
    | { kind: 'pin'; nodeId: string; pinned: boolean }
    | { kind: 'snooze'; nodeId?: string }
export type CollectorStatus = { account: string | null; nodeId?: string } & (
    | { status: 'stopped' | 'starting' | 'reporting' }
    | { status: 'pairing'; code: string }
    | { status: 'error'; message: string }
)

export const localNodeId = 'this-machine'
export type LocalSnapshot = {
    node: Pick<MonitorNode, 'name' | 'platform' | 'hostname' | 'arch' | 'osVersion'>
    sample: MonitorLive
    status: 'stopped' | 'starting' | 'collecting' | 'error'
    /** Sections the local collector gathered next to the sample, by name. Absent in shells that predate them. */
    sections?: Record<string, unknown>
}

export function matchesDesktopHost(
    node: MonitorNode,
    local: Pick<LocalSnapshot['node'], 'hostname' | 'platform' | 'arch'>,
) {
    return sameMonitorHost(node, local)
}

export type DesktopUpdateStatus =
    | { status: 'idle' }
    | { status: 'available' | 'ready'; version: string; message?: string }
    | { status: 'downloading'; version: string; progress: number }
    | { status: 'installing'; version: string }

export type TaskManagerWindowTarget = {
    id: string
    name: string
    local: boolean
    platform?: string
    osVersion?: string | null
    arch?: string | null
    refreshIntervalMs?: number | null
    tab?: 'processes' | 'startup' | 'history'
    at?: string
}

export type AlertChannel = 'discord' | 'telegram' | 'slack' | 'email' | 'ntfy' | 'webhook'
export type AlertDestinations = {
    discord: { url: string }
    telegram: { token: string; chatId: string }
    slack: { url: string }
    email: {
        host: string
        port: number
        security: 'starttls' | 'tls'
        username: string
        password: string
        from: string
        to: string
    }
    ntfy: { server?: string; topic: string; token?: string }
    webhook: { url: string; secret?: string; headers?: { name: string; value: string }[] }
}
export type AlertChannelState = {
    configured: boolean
    enabled: boolean
    excludedNodeIds: string[]
    includeLikelyCause: boolean
    destination?: { label: string }
    lastError?: string
}
export type AlertChannelStates = Record<AlertChannel, AlertChannelState>

/** A selected cleanup object as the desktop shell takes it: its id and the runtime object the user saw. */
export type LocalCleanupRef = { id: string; instance: string }

/**
 * The risk the wizard shows for one object of an approval, passed to the native confirmation so it can name the
 * risky objects. The desktop shell treats it as untrusted display data: it accepts only ids of the approved dry run,
 * at most three reasons of at most 200 characters each, and it can only add warnings.
 */
export type LocalCleanupRisk = { id: string; level: CleanupRiskLevel; reasons: string[] }

/** One object of a local cleanup job as the desktop shell records it. */
export type LocalCleanupItemRecord = {
    id: string
    kind: CleanupResourceKind
    name: string
    instance: string
    status: CleanupItemStatus
    attempts: number
    retryable: boolean
    estimatedBytes: number | null
    reclaimedBytes: number | null
    reclaimedExact: boolean
    message: string | null
}

/** A local cleanup job as the desktop shell records it. The app derives totals and labels from the items. */
export type LocalCleanupJobRecord = {
    id: string
    mode: CleanupJobMode
    status: CleanupJobStatus
    dryRunId: string | null
    approvedJobId: string | null
    failure: { code: string; message: string } | null
    items: LocalCleanupItemRecord[]
    canApprove: boolean
    approvableUntil: string | null
    createdAt: string
    startedAt: string | null
    finishedAt: string | null
}

/** What the desktop shell answers to a dry run or an execution: the job, a protection refusal, or the changes that refused it. */
export type LocalCleanupAnswer =
    | { status: 'job'; job: LocalCleanupJobRecord }
    | { status: 'changed'; message: string; changes: CleanupInventoryChange[] }
    | {
          status: 'protected'
          code: 'PROTECTED'
          message: string
          protectedIds: string[]
          items: CleanupProtectedItem[]
      }

/** Local cleanup history read from the desktop shell for last-seen-running and regret assessment. */
export type LocalCleanupHistory = {
    lastSeenRunning: Record<string, number>
    historySince: number | null
    regrets: CleanupRegretEntry[]
}

/** The state of a local benchmark run as the desktop shell records it. */
export type LocalBenchmarkRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** Who started a local benchmark run: the user, or the opt-in schedule of the desktop app. */
export type LocalBenchmarkTrigger = 'manual' | 'schedule'

/** A local benchmark run as the desktop shell records it. The report is the version 1 report of the agent. */
export type LocalBenchmarkRunRecord = {
    id: string
    status: LocalBenchmarkRunStatus
    trigger: LocalBenchmarkTrigger
    settings: Record<string, unknown>
    maxDurationMs: number
    cancelRequested: boolean
    failure: { code: string; message: string } | null
    report: unknown
    createdAt: string
    startedAt: string | null
    finishedAt: string | null
}

/** What the desktop shell answers to a start: the run that began, or that the user declined the native dialog. */
export type LocalBenchmarkStartAnswer = { status: 'started'; run: LocalBenchmarkRunRecord } | { status: 'declined' }

/** The opt-in schedule of the local standard benchmark. The times are local `HH:MM` text. */
export type LocalBenchmarkSchedule = {
    enabled: boolean
    windowStart: string
    windowEnd: string
    minIntervalHours: number
    idleMinutes: number
    lastAttemptAt: string | null
}

/** The fields of the schedule the user may change. */
export type LocalBenchmarkSchedulePatch = Partial<Omit<LocalBenchmarkSchedule, 'lastAttemptAt'>>

interface DesktopPlatform {
    copyWorkspaceLink?(url: string): Promise<void>
    saveMetricsExport(name: string, text: string): Promise<boolean | void>
    saveSnapshotArchive?(name: string, data: Uint8Array): Promise<boolean>
    queryPrometheus?(url: string): Promise<{ status: number; body: string }>
    prometheusAlerts?(request: PrometheusAlertRequest): Promise<PrometheusAlert[]>
    platform: string
    isTaskWindow?: boolean
    updateStatus?(): Promise<DesktopUpdateStatus>
    downloadUpdate?(): Promise<void>
    installUpdate?(): Promise<void>
    onUpdateStatus?(listener: (status: DesktopUpdateStatus) => void): () => void
    updateTray(state: TrayState): Promise<void>
    setShortcut(enabled: boolean): Promise<boolean>
    notifyAlerts?(
        account: string | undefined,
        alerts: AlertTransition[],
        options?: { channels?: boolean },
    ): Promise<void>
    /** Adds the top local processes to firing local alerts under `data.evidence`. Returns the alerts unchanged on failure. */
    attachLocalAlertEvidence?(
        alerts: AlertTransition[],
    ): Promise<(AlertTransition & { data?: Record<string, unknown> })[]>
    notificationChannels(account?: string): Promise<AlertChannelStates>
    onNotificationChannelStatus?(
        listener: (event: { account?: string; channel: AlertChannel; lastError?: string }) => void,
    ): () => void
    saveNotificationChannel<K extends AlertChannel>(
        account: string | undefined,
        channel: K,
        input: {
            enabled: boolean
            destination?: AlertDestinations[K] | null
            excludedNodeIds?: string[]
            includeLikelyCause?: boolean
        },
    ): Promise<AlertChannelState>
    testNotificationChannel(account: string | undefined, channel: AlertChannel): Promise<void>
    testNotification(): Promise<boolean>
    onNotificationFailure(listener: () => void): () => void
    syncCollector(
        account: string | null,
        enabled: boolean,
        taskManagement: boolean,
        workloadManagement: boolean,
    ): Promise<void>
    setLocalCollection(enabled: boolean): Promise<void>
    setLocalRefreshInterval?(intervalMs: number | null): Promise<number>
    onLocalRefreshInterval?(listener: (intervalMs: number | null) => void): () => void
    workspaceVisible?(): Promise<boolean>
    onWorkspaceVisible?(listener: (visible: boolean) => void): () => void
    onTrayPanelVisible?(listener: (visible: boolean) => void): () => void
    onPanelIntent?(listener: (intent: PanelIntent) => void): () => void
    publishPanelDetails?(details: PanelDetails): Promise<boolean>
    openQuickPanel?(): Promise<void>
    trayStatus?(): Promise<TrayStatus>
    localSnapshot(): Promise<LocalSnapshot>
    localSummary?(): Promise<LocalSnapshot>
    localSeries(start: number, end: number, keys: string[], relative: boolean): Promise<MonitorSeries>
    setLocalWorkloadManagement?(enabled: boolean): Promise<void>
    localWorkloadActions?(target: string, operation?: WorkloadOperation): Promise<WorkloadActions>
    localTasks(): Promise<MonitorTasks>
    localProcessHistory?(from: number, to: number, name?: string, limit?: number): Promise<ProcessHistoryResponse>
    forceQuitLocalTask(pid: MonitorTaskTarget['pid'], started: MonitorTaskTarget['started']): Promise<void>
    localProcessAction?(args: ProcessActionArgs): Promise<NonNullable<MonitorTasks['job']>>
    localProcessDetails?(
        pid: MonitorTaskTarget['pid'],
        started: MonitorTaskTarget['started'],
    ): Promise<ProcessDetails | null>
    showLocalProcessFile?(
        pid: MonitorTaskTarget['pid'],
        started: MonitorTaskTarget['started'],
    ): Promise<{ ok: boolean; reason?: string }>
    localStartupAction?(input: {
        id: string
        action: StartupItemAction
        name?: string
    }): Promise<StartupItemActionResult | { status: 'cancelled'; itemId: string; action: StartupItemAction }>
    localCleanupJobs?(): Promise<LocalCleanupJobRecord[]>
    localCleanupDryRun?(items: LocalCleanupRef[]): Promise<LocalCleanupAnswer>
    localCleanupExecute?(
        dryRunId: string,
        items: LocalCleanupRef[],
        risks?: LocalCleanupRisk[],
    ): Promise<LocalCleanupAnswer>
    localCleanupProtections?(): Promise<CleanupProtection[]>
    localCleanupAddProtection?(input: CleanupProtectionInput): Promise<CleanupProtection>
    localCleanupRemoveProtection?(id: string): Promise<boolean>
    localCleanupHistory?(): Promise<LocalCleanupHistory>
    localCleanupSuggestions?(): Promise<CleanupPinSuggestion[]>
    localCleanupRecordUntick?(input: CleanupChoiceInput): Promise<CleanupChoiceRecordResult>
    localCleanupDismissSuggestion?(id: string): Promise<boolean>
    localBenchmarkRuns?(): Promise<LocalBenchmarkRunRecord[]>
    localBenchmarkStart?(input: { settings?: Record<string, unknown> }): Promise<LocalBenchmarkStartAnswer>
    localBenchmarkCancel?(runId: string): Promise<LocalBenchmarkRunRecord>
    localBenchmarkSchedule?(): Promise<LocalBenchmarkSchedule>
    setLocalBenchmarkSchedule?(patch: LocalBenchmarkSchedulePatch): Promise<LocalBenchmarkSchedule>
    openTaskManager?(target: TaskManagerWindowTarget): Promise<void>
    collectorStatus(): Promise<CollectorStatus>
    onCollectorStatus(listener: (status: CollectorStatus) => void): () => void
    onNavigate(listener: (path: string) => void): () => void
    // Optional so the web app keeps working with desktop builds that predate the Performance Monitor.
    overlayStatus?(): Promise<OverlayStatus>
    overlayScreenAccess?(action: 'check' | 'request' | 'settings'): Promise<boolean | undefined>
    listOverlayApplications?(): Promise<Record<string, string>>
    launchOverlay?(settings: OverlaySettings): Promise<OverlayStatus>
    stopOverlay?(): Promise<OverlayStatus>
    configureOverlay?(settings: OverlaySettings): Promise<void>
    onOverlayStatus?(listener: (status: OverlayStatus) => void): () => void
    // Optional so the web app keeps working with desktop builds that predate the agent settings.
    agentSettings?: AgentSettingsBridge
}
declare global {
    interface Window {
        nodeStatsDesktop?: DesktopPlatform
    }
}
export const desktopPlatform = () => (isDesktop && typeof window !== 'undefined' ? window.nodeStatsDesktop : undefined)

const defaults = {
    metrics: [...utilizationMetrics] as TrayMetric[],
    hudSize: 'Standard' as (typeof hudSizes)[number],
    hudFontSize: 13 as (typeof hudFontSizes)[number],
    pinnedNode: '',
    pinnedNodes: [] as string[],
    favorites: [] as string[],
    collectorPaused: false,
    localRefreshIntervalMs: null as number | null,
    taskManagement: false,
    workloadManagement: false,
    shortcut: true,
    alerts: alertDefaults,
    overlay: defaultOverlay,
}
export function normalizeLocalRefreshIntervalMs(value: unknown): number | null {
    return typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= MONITOR_REFRESH_MIN_MS &&
        value <= MONITOR_REFRESH_MAX_MS
        ? value
        : null
}
export type DesktopPreferences = typeof defaults
const eventName = 'nodestats-desktop-preferences'
const storageKey = (user?: string) => (user ? 'nodestats:desktop:' + user : 'nodestats:desktop-local')
const collectionKey = 'nodestats:local-collection-paused'
const subscribe = (change: () => void) => {
    window.addEventListener(eventName, change)
    window.addEventListener('storage', change)
    return () => {
        window.removeEventListener(eventName, change)
        window.removeEventListener('storage', change)
    }
}
const serverSnapshot = () => null
export function useDesktopPreferences(user?: string) {
    const data = useSyncExternalStore(
        subscribe,
        () => (user || isDesktop ? localStorage.getItem(storageKey(user)) : null),
        serverSnapshot,
    )
    if (!data) return defaults
    try {
        const saved = JSON.parse(data) as Partial<DesktopPreferences>
        return {
            metrics: Array.isArray(saved.metrics)
                ? [...new Set(saved.metrics.filter((metric) => trayMetrics.includes(metric)))]
                : defaults.metrics,
            hudSize: hudSizes.find((size) => size === saved.hudSize) ?? defaults.hudSize,
            hudFontSize: hudFontSizes.find((size) => size === saved.hudFontSize) ?? defaults.hudFontSize,
            pinnedNode: typeof saved.pinnedNode === 'string' ? saved.pinnedNode : '',
            pinnedNodes: migratePins(saved),
            favorites: Array.isArray(saved.favorites)
                ? [...new Set(saved.favorites.filter((id) => typeof id === 'string'))]
                : [],
            collectorPaused: saved.collectorPaused === true,
            localRefreshIntervalMs: normalizeLocalRefreshIntervalMs(saved.localRefreshIntervalMs),
            taskManagement: saved.taskManagement === true,
            workloadManagement: saved.workloadManagement === true,
            shortcut: saved.shortcut !== false,
            alerts: normalizeAlertPreferences(saved.alerts),
            overlay: normalizeOverlay(saved.overlay),
        }
    } catch {
        return defaults
    }
}
export function useLocalCollectionPaused(user?: string) {
    const { collectorPaused } = useDesktopPreferences(user)
    return useSyncExternalStore(
        subscribe,
        () => {
            const saved = localStorage.getItem(collectionKey)
            return saved === null ? collectorPaused : saved === 'true'
        },
        () => false,
    )
}
export function setLocalCollectionPaused(paused: boolean) {
    localStorage.setItem(collectionKey, String(paused))
    window.dispatchEvent(new Event(eventName))
}
export function rememberLocalCollectionPreference(paused: boolean) {
    if (localStorage.getItem(collectionKey) === null) setLocalCollectionPaused(paused)
}
export function normalizeThreshold(value: unknown) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.max(50, Math.min(100, Math.round(value)))
        : defaults.alerts.threshold
}
export function saveDesktopPreferences(user: string | undefined, preferences: DesktopPreferences) {
    localStorage.setItem(storageKey(user), JSON.stringify(preferences))
    window.dispatchEvent(new Event(eventName))
}
export function useCollectorStatus(user: string | undefined) {
    const [status, setStatus] = useState<CollectorStatus>()
    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform || !user) return
        let fresh = true
        const cleanup = platform.onCollectorStatus((next) => {
            fresh = false
            setStatus(next)
        })
        void platform
            .collectorStatus()
            .then((next) => {
                if (fresh) setStatus(next)
            })
            .catch(() => undefined)
        return () => {
            fresh = false
            cleanup()
        }
    }, [user])
    return status?.account === user ? status : undefined
}

// One store for every subscriber, so the sidebar indicator and the dialog always agree.
let overlayStatus: OverlayStatus | undefined
let stopWatchingOverlay: (() => void) | undefined
const overlayListeners = new Set<() => void>()
export function publishOverlayStatus(status: OverlayStatus) {
    overlayStatus = status
    overlayListeners.forEach((listener) => listener())
}
function subscribeOverlay(change: () => void) {
    overlayListeners.add(change)
    const platform = desktopPlatform()
    if (overlayListeners.size === 1 && platform?.overlayStatus) {
        let fresh = true
        const cleanup = platform.onOverlayStatus?.((next) => {
            fresh = false
            publishOverlayStatus(next)
        })
        void platform
            .overlayStatus()
            .then((next) => {
                if (fresh) publishOverlayStatus(next)
            })
            .catch(() => undefined)
        stopWatchingOverlay = () => {
            fresh = false
            cleanup?.()
        }
    }
    return () => {
        overlayListeners.delete(change)
        if (overlayListeners.size) return
        stopWatchingOverlay?.()
        stopWatchingOverlay = undefined
    }
}
export function useOverlayStatus() {
    return useSyncExternalStore(
        subscribeOverlay,
        () => overlayStatus,
        () => undefined,
    )
}
