/* eslint-disable @typescript-eslint/no-require-imports -- Electron's sandboxed preload uses CommonJS. */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('fullstackNative', {
    secureStorage: {
        get: (key) => ipcRenderer.invoke('native:storage:get', key),
        set: (key, value) => ipcRenderer.invoke('native:storage:set', key, value),
        remove: (key) => ipcRenderer.invoke('native:storage:remove', key),
    },
    openAccount: (url) => ipcRenderer.invoke('native:open-account', url),
    emailSignIn: (action, input) => ipcRenderer.invoke('native:email-sign-in', action, input),
    verifySecurityCheck: () => ipcRenderer.invoke('native:security-check'),
    openExternal: (url) => ipcRenderer.invoke('native:open-external', url),
    onDeepLink: async (listener) => {
        const handler = (_event, url) => listener(url)
        ipcRenderer.on('native:deep-link', handler)
        return () => ipcRenderer.removeListener('native:deep-link', handler)
    },
    getLaunchUrl: () => ipcRenderer.invoke('native:get-launch-url'),
})

function subscribe(channel, listener) {
    const handler = (_event, value) => listener(value)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('nodeStatsDesktop', {
    platform: process.platform,
    isTaskWindow: process.argv.includes('--nodestats-task-window'),
    updateStatus: () => ipcRenderer.invoke('desktop:update-status'),
    copyWorkspaceLink: (url) => ipcRenderer.invoke('desktop:copy-workspace-link', url),
    saveMetricsExport: (name, text) => ipcRenderer.invoke('desktop:save-metrics-export', name, text),
    saveSnapshotArchive: (name, data) => ipcRenderer.invoke('desktop:save-snapshot-archive', name, data),
    queryPrometheus: (url) => ipcRenderer.invoke('desktop:query-prometheus', url),
    prometheusAlerts: (request) => ipcRenderer.invoke('desktop:prometheus-alerts', request),
    downloadUpdate: () => ipcRenderer.invoke('desktop:download-update'),
    installUpdate: () => ipcRenderer.invoke('desktop:install-update'),
    onUpdateStatus: (listener) => subscribe('desktop:update-status', listener),
    updateTray: (state) => ipcRenderer.invoke('desktop:tray', state),
    setShortcut: (enabled) => ipcRenderer.invoke('desktop:shortcut', enabled),
    notifyAlerts: (account, alerts, options) => ipcRenderer.invoke('desktop:notify-alerts', account, alerts, options),
    attachLocalAlertEvidence: (alerts) => ipcRenderer.invoke('desktop:local-alert-evidence', alerts),
    notificationChannels: (account) => ipcRenderer.invoke('desktop:notification-channels', account),
    onNotificationChannelStatus: (listener) => subscribe('desktop:notification-channel-status', listener),
    saveNotificationChannel: (account, channel, input) =>
        ipcRenderer.invoke('desktop:save-notification-channel', account, channel, input),
    testNotificationChannel: (account, channel) =>
        ipcRenderer.invoke('desktop:test-notification-channel', account, channel),
    testNotification: () => ipcRenderer.invoke('desktop:test-notification'),
    onNotificationFailure: (listener) => subscribe('desktop:notification-failed', listener),
    syncCollector: (account, enabled, taskManagement, workloadManagement) =>
        ipcRenderer.invoke('desktop:collector', account, enabled, taskManagement, workloadManagement),
    agentSettings: {
        read: () => ipcRenderer.invoke('desktop:agent-settings-read'),
        apply: (patch) => ipcRenderer.invoke('desktop:agent-settings-apply', patch),
    },
    setLocalCollection: (enabled) => ipcRenderer.invoke('desktop:local-collection', enabled),
    setLocalRefreshInterval: (intervalMs) => ipcRenderer.invoke('desktop:local-refresh-interval', intervalMs),
    onLocalRefreshInterval: (listener) => subscribe('desktop:local-refresh-interval', listener),
    workspaceVisible: () => ipcRenderer.invoke('desktop:workspace-visible'),
    onWorkspaceVisible: (listener) => subscribe('desktop:workspace-visible', listener),
    onTrayPanelVisible: (listener) => subscribe('desktop:tray-panel-visible', listener),
    onPanelIntent: (listener) => subscribe('desktop:panel-intent', listener),
    publishPanelDetails: (details) => ipcRenderer.invoke('desktop:panel-details', details),
    openQuickPanel: () => ipcRenderer.invoke('desktop:open-quick-panel'),
    trayStatus: () => ipcRenderer.invoke('desktop:tray-status'),
    localSnapshot: () => ipcRenderer.invoke('desktop:local-snapshot'),
    localSummary: () => ipcRenderer.invoke('desktop:local-summary'),
    localSeries: (start, end, keys, relative) => ipcRenderer.invoke('desktop:local-series', start, end, keys, relative),
    setLocalWorkloadManagement: (enabled) => ipcRenderer.invoke('desktop:local-workload-management', enabled),
    localWorkloadActions: (target, operation) =>
        ipcRenderer.invoke('desktop:local-workload-actions', target, operation),
    localTasks: () => ipcRenderer.invoke('desktop:local-tasks'),
    localProcessHistory: (from, to, name, limit) =>
        ipcRenderer.invoke('desktop:local-process-history', from, to, name, limit),
    forceQuitLocalTask: (pid, started) => ipcRenderer.invoke('desktop:local-force-quit', pid, started),
    localProcessAction: (args) => ipcRenderer.invoke('desktop:local-process-action', args),
    localProcessDetails: (pid, started) => ipcRenderer.invoke('desktop:local-process-details', pid, started),
    showLocalProcessFile: (pid, started) => ipcRenderer.invoke('desktop:local-show-process-file', pid, started),
    localStartupAction: (input) => ipcRenderer.invoke('desktop:local-startup-action', input),
    localCleanupJobs: () => ipcRenderer.invoke('desktop:local-cleanup-jobs'),
    localCleanupDryRun: (items) => ipcRenderer.invoke('desktop:local-cleanup-dry-run', items),
    localCleanupExecute: (dryRunId, items, risks) =>
        ipcRenderer.invoke('desktop:local-cleanup-execute', dryRunId, items, risks),
    localCleanupProtections: () => ipcRenderer.invoke('desktop:local-cleanup-protections'),
    localCleanupAddProtection: (input) => ipcRenderer.invoke('desktop:local-cleanup-add-protection', input),
    localCleanupRemoveProtection: (id) => ipcRenderer.invoke('desktop:local-cleanup-remove-protection', id),
    localCleanupHistory: () => ipcRenderer.invoke('desktop:local-cleanup-history'),
    localCleanupSuggestions: () => ipcRenderer.invoke('desktop:local-cleanup-suggestions'),
    localCleanupRecordUntick: (input) => ipcRenderer.invoke('desktop:local-cleanup-record-untick', input),
    localCleanupDismissSuggestion: (id) => ipcRenderer.invoke('desktop:local-cleanup-dismiss-suggestion', id),
    localBenchmarkRuns: () => ipcRenderer.invoke('desktop:local-benchmark-runs'),
    localBenchmarkStart: (input) => ipcRenderer.invoke('desktop:local-benchmark-start', input),
    localBenchmarkCancel: (runId) => ipcRenderer.invoke('desktop:local-benchmark-cancel', runId),
    localBenchmarkSchedule: () => ipcRenderer.invoke('desktop:local-benchmark-schedule'),
    setLocalBenchmarkSchedule: (patch) => ipcRenderer.invoke('desktop:local-benchmark-set-schedule', patch),
    openTaskManager: (target) => ipcRenderer.invoke('desktop:open-task-manager', target),
    collectorStatus: () => ipcRenderer.invoke('desktop:collector-status'),
    onCollectorStatus: (listener) => subscribe('collector:status', listener),
    onNavigate: (listener) => subscribe('desktop:navigate', listener),
    overlayStatus: () => ipcRenderer.invoke('desktop:overlay-status'),
    ...(process.platform === 'darwin'
        ? {
              overlayScreenAccess: (action) => ipcRenderer.invoke('desktop:overlay-screen-access', action),
              listOverlayApplications: () => ipcRenderer.invoke('desktop:overlay-applications'),
          }
        : {}),
    launchOverlay: (settings) => ipcRenderer.invoke('desktop:overlay-launch', settings),
    stopOverlay: () => ipcRenderer.invoke('desktop:overlay-stop'),
    configureOverlay: (settings) => ipcRenderer.invoke('desktop:overlay-configure', settings),
    onOverlayStatus: (listener) => subscribe('desktop:overlay-status', listener),
})
