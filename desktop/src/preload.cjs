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
    updateStatus: () => ipcRenderer.invoke('desktop:update-status'),
    copyWorkspaceLink: (url) => ipcRenderer.invoke('desktop:copy-workspace-link', url),
    saveMetricsExport: (name, text) => ipcRenderer.invoke('desktop:save-metrics-export', name, text),
    downloadUpdate: () => ipcRenderer.invoke('desktop:download-update'),
    installUpdate: () => ipcRenderer.invoke('desktop:install-update'),
    onUpdateStatus: (listener) => subscribe('desktop:update-status', listener),
    updateTray: (state) => ipcRenderer.invoke('desktop:tray', state),
    setShortcut: (enabled) => ipcRenderer.invoke('desktop:shortcut', enabled),
    notifyAlerts: (account, alerts) => ipcRenderer.invoke('desktop:notify-alerts', account, alerts),
    testNotification: () => ipcRenderer.invoke('desktop:test-notification'),
    onNotificationFailure: (listener) => subscribe('desktop:notification-failed', listener),
    syncCollector: (account, enabled, taskManagement, workloadManagement) =>
        ipcRenderer.invoke('desktop:collector', account, enabled, taskManagement, workloadManagement),
    setLocalCollection: (enabled) => ipcRenderer.invoke('desktop:local-collection', enabled),
    setLocalRefreshInterval: (intervalMs) => ipcRenderer.invoke('desktop:local-refresh-interval', intervalMs),
    onLocalRefreshInterval: (listener) => subscribe('desktop:local-refresh-interval', listener),
    localSnapshot: () => ipcRenderer.invoke('desktop:local-snapshot'),
    localSeries: (start, end, keys, relative) => ipcRenderer.invoke('desktop:local-series', start, end, keys, relative),
    localTasks: () => ipcRenderer.invoke('desktop:local-tasks'),
    forceQuitLocalTask: (pid, started) => ipcRenderer.invoke('desktop:local-force-quit', pid, started),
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
