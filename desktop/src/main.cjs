/* eslint-disable @typescript-eslint/no-require-imports -- Electron's main process uses CommonJS. */
const { createHash, randomUUID } = require('node:crypto')
const { existsSync, readFileSync } = require('node:fs')
const { mkdir, readFile, rename, stat, unlink, writeFile } = require('node:fs/promises')
const { dirname, isAbsolute, join, relative, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const electron = require('electron')
const {
    app,
    BrowserWindow,
    clipboard,
    dialog,
    globalShortcut,
    ipcMain,
    Menu,
    MenuItem,
    net,
    Notification,
    protocol,
    safeStorage,
    session,
    shell,
    systemPreferences,
} = electron

const { createCollector, collectorExecutable } = require('./collector.cjs')
const { createAccountRequests } = require('./account-requests.cjs')
const { createAgentSettings } = require('./agent-settings.cjs')
const { createAccountSession, createSessionVerifier } = require('./account-session.cjs')
const { createLocalCollector } = require('./local-collector.cjs')
const { createLocalBenchmark, formatDuration, standardBudgetMs } = require('./local-benchmark.cjs')
const { createBenchmarkSchedule, createScheduleStore } = require('./local-benchmark-schedule.cjs')
const { createLocalCleanup } = require('./local-cleanup.cjs')
const { attachLocalAlertEvidence } = require('./alert-monitor.cjs')
const { createOverlayController } = require('./overlay-controller.cjs')
const { createOverlayManager } = require('./overlay-manager.cjs')
const { createOverlayPreferences } = require('./overlay-preferences.cjs')
const { createThrottleMonitor } = require('./throttle-monitor.cjs')
const { installApplicationMenu } = require('./tray/app-menu.cjs')
const { createTray, normalizeSnapshot, trayConnection } = require('./tray.cjs')
const { createNotificationChannels } = require('./notification-channels.cjs')
const { createDeepLinks } = require('./deep-links.cjs')
const { createSnapshotSaver } = require('./binary-export.cjs')
const { createEmailSignIn } = require('./email-sign-in.cjs')
const { queryPrometheus } = require('./prometheus.cjs')
const { createPrometheusAlerts } = require('./prometheus-alerts.cjs')
const { createWindowMotion } = require('./window-motion.cjs')
const { createUpdater } = require('./update.cjs')
const startup = require('./startup.cjs')

const root = resolve(__dirname, '..')
const configFile = resolve(root, '.generated/config.json')
if (!existsSync(configFile)) throw new Error('Run pnpm electron:prepare before starting Electron')
const config = JSON.parse(readFileSync(configFile, 'utf8'))
const renderer = resolve(root, 'renderer')
const appOrigin = 'app://localhost'
const apiOrigin = new URL(config.apiUrl).origin
const socketOrigin = apiOrigin.replace(/^http/, 'ws')
const webOrigin = new URL(config.webUrl).origin
const updater = createUpdater({
    app,
    config,
    dialog,
    shell,
    publish: (status) => send('desktop:update-status', status),
})
const emailSignIn = createEmailSignIn({
    apiUrl: config.apiUrl,
    origin: appOrigin,
    request: (...args) => net.fetch(...args),
})
const taskWindows = new Map()
let mainWindow
let mainWindowMotion
let linksReady = false
let tray
let applicationMenu
let quitting = false
let initialized = false
const accelerator = 'CommandOrControl+Shift+N'
const trayProbeBudgetMs = 750
const notifications = new Set()

function send(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

function broadcastToTaskWindows(channel, payload) {
    for (const win of taskWindows.values()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload)
    }
}

function broadcast(channel, payload) {
    send(channel, payload)
    broadcastToTaskWindows(channel, payload)
}

const normalSampleIntervalMs = 1000
let configuredLocalRawMs = null
let configuredLocalIntervalMs = normalSampleIntervalMs
let lastLocalRefreshSetAt = 0

const collector = createCollector({
    app,
    config,
    root,
    publish: (status) => send('collector:status', status),
    onConfig: (refreshIntervalMs) => {
        if (Date.now() - lastLocalRefreshSetAt < 5000) return
        if (refreshIntervalMs === configuredLocalRawMs) return
        configuredLocalRawMs = refreshIntervalMs
        configuredLocalIntervalMs =
            refreshIntervalMs === null
                ? normalSampleIntervalMs
                : Math.min(60_000, Math.max(10, Math.round(refreshIntervalMs)))
        localCollector.setIntervalMs(configuredLocalIntervalMs)
        broadcast('desktop:local-refresh-interval', refreshIntervalMs)
    },
})

const linuxOverlay = process.platform === 'linux'
const hasX11Display = linuxOverlay && Boolean(process.env.DISPLAY)
const hasWaylandDisplay =
    linuxOverlay &&
    (Boolean(process.env.WAYLAND_DISPLAY || process.env.WAYLAND_SOCKET) || process.env.XDG_SESSION_TYPE === 'wayland')
let overlayCapabilities
let overlayProbe

function overlayStatus(status) {
    const unavailable =
        linuxOverlay &&
        status.supported &&
        (overlayCapabilities ? !overlayCapabilities.supported : !hasX11Display && !hasWaylandDisplay)
    return {
        ...status,
        ...(overlayCapabilities?.nativeWayland
            ? { nativeWayland: true, applicationTargeting: overlayCapabilities.applicationTargeting }
            : {}),
        ...(unavailable
            ? {
                  supported: false,
                  error: 'The HUD needs a Wayland compositor with layer-shell support or an X11 display (including XWayland).',
              }
            : {}),
        ...overlayController.describe(),
        collecting: localCollector.isEnabled(),
    }
}

function publishOverlay(status = overlay.status()) {
    broadcast('desktop:overlay-status', overlayStatus(status))
    tray?.refreshHud()
    applicationMenu?.refresh()
}

async function probeOverlay() {
    if (!hasWaylandDisplay || !overlay.status().supported) return
    overlayProbe ??= overlay
        .capabilities()
        .then((capabilities) => {
            overlayCapabilities = capabilities
        })
        .catch(() => {
            // A missing or unreachable native helper can still use the X11 backend.
            overlayCapabilities = { supported: hasX11Display }
        })
    await overlayProbe
}

const overlay = createOverlayManager({
    executable: join(
        dirname(collectorExecutable(app, root)),
        process.platform === 'win32' ? 'nodestats-overlay.exe' : 'nodestats-overlay',
    ),
    getSampleIntervalMs: () => configuredLocalIntervalMs,
    publish: publishOverlay,
})

const overlayController = createOverlayController({
    manager: overlay,
    preferences: createOverlayPreferences({ directory: () => app.getPath('userData') }),
    isSupported: () => overlayStatus(overlay.status()).supported,
    prepare: probeOverlay,
    onChange: () => publishOverlay(),
})

const throttleMonitor = createThrottleMonitor({ getPowerMonitor: () => electron.powerMonitor })

const localCollector = createLocalCollector({
    executable: collectorExecutable(app, root),
    stateDirectory: () => app.getPath('userData'),
    extraMetrics: () => [...overlay.frameMetrics(), ...throttleMonitor.metrics()],
    forward: (sample, metalFps) => {
        overlay.push(sample, metalFps)
        collector.forward(sample)
    },
    server: apiOrigin,
})

let pairedCollectorRequest = null

const agentSettings = createAgentSettings({
    executable: collectorExecutable(app, root),
    userData: () => app.getPath('userData'),
    server: apiOrigin,
    pairedFlags: () => ({
        taskManagement: pairedCollectorRequest?.taskManagement === true,
        workloadManagement: pairedCollectorRequest?.workloadManagement === true,
    }),
    confirm: async ({ title, message, detail }) => {
        const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            buttons: ['Cancel', 'Allow'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title,
            message,
            detail,
        })
        return response === 1
    },
})

async function syncPairedCollector(user, enabled, taskManagement, workloadManagement) {
    pairedCollectorRequest = user === null ? null : { user, enabled, taskManagement, workloadManagement }
    if (user !== null && enabled) {
        await agentSettings
            .syncAccount(user)
            .catch((error) => console.error('Could not copy the agent settings to the account collector', error))
    }
    return collector.sync(user, enabled, taskManagement, workloadManagement)
}

async function restartCollectorsForSettings({ local, paired }) {
    if (local && localCollector.isEnabled()) {
        localCollector.setEnabled(false)
        localCollector.setEnabled(true)
    }
    if (paired && pairedCollectorRequest?.enabled) {
        const { user, enabled, taskManagement, workloadManagement } = pairedCollectorRequest
        await collector.stop()
        await collector.sync(user, enabled, taskManagement, workloadManagement)
    }
}

function deliverPanelIntent(intent) {
    if (!linksReady || !mainWindow || mainWindow.isDestroyed()) return false
    mainWindow.webContents.send('desktop:panel-intent', intent)
    return true
}

function openWorkspace(path) {
    void showWorkspace(path).catch((error) => console.error('Could not open NodeStats', error))
}

function showNotification({ title, body, id, path }) {
    if (!Notification.isSupported()) return false
    const notification = new Notification({ title, body })
    notifications.add(notification)
    if (notifications.size > 20) notifications.delete(notifications.values().next().value)
    notification.once('click', () => {
        notifications.delete(notification)
        openWorkspace(path ?? (id ? '/?node=' + encodeURIComponent(id) : '/'))
    })
    notification.once('close', () => notifications.delete(notification))
    notification.once('failed', (_event, error) => {
        notifications.delete(notification)
        console.warn('Could not deliver a native NodeStats notification', error)
        send('desktop:notification-failed')
    })
    notification.show()
    return true
}

function showAlertBatch(alerts, summary) {
    if (!alerts.length) return
    try {
        const batch = alerts.length > 3 ? [summary] : alerts
        for (const alert of batch) {
            if (!showNotification(alert)) {
                send('desktop:notification-failed')
                break
            }
        }
    } catch {
        send('desktop:notification-failed')
    }
}

function publishAlertBatch(account, alerts) {
    void notificationChannels.publish(account, alerts).catch(() => {
        console.warn('Could not load NodeStats notification channels.')
    })
}

async function showWorkspace(path) {
    if (!mainWindow || mainWindow.isDestroyed()) {
        await createWindow(path)
        return
    }
    mainWindowMotion?.show()
    mainWindow.focus()
    if (linksReady) send('desktop:navigate', path)
    else await mainWindow.loadURL(appOrigin + path)
}

function isApplicationUrl(value) {
    try {
        const url = new URL(value)
        return url.protocol === 'app:' && url.hostname === 'localhost' && !url.port && !url.username && !url.password
    } catch {
        return false
    }
}

protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
])
app.setName(config.appName)
if (process.platform === 'linux') app.setDesktopName(config.bundleId + '.desktop')
if (process.platform === 'win32') app.setAppUserModelId(config.bundleId)
app.setPath('userData', join(app.getPath('appData'), config.appId))

if (!app.requestSingleInstanceLock()) app.quit()

const applicationLinks = createDeepLinks(config.scheme, (value) => {
    if (!linksReady || !mainWindow || mainWindow.isDestroyed()) return false
    mainWindow.webContents.send('native:deep-link', value)
    return true
})
function deepLink(value) {
    if (!applicationLinks.receive(value)) return
    if (initialized && (!mainWindow || mainWindow.isDestroyed())) openWorkspace('/')
    else {
        mainWindowMotion?.show()
        mainWindow?.focus()
    }
}

app.on('open-url', (event, url) => {
    event.preventDefault()
    deepLink(url)
})
app.on('second-instance', (_event, commandLine) => {
    if (commandLine.includes(startup.flag)) return
    for (const value of commandLine) deepLink(value)
    mainWindowMotion?.show()
    mainWindow?.focus()
})
for (const value of process.argv.slice(1)) deepLink(value)

function externalUrl(value) {
    const url = new URL(value)
    if (url.username || url.password) throw new Error('Browser URL must not contain credentials')
    if (url.protocol === 'https:') return url.toString()
    if (config.development && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        return url.toString()
    throw new Error('Only HTTPS browser addresses are allowed')
}

async function serve(request) {
    try {
        const url = new URL(request.url)
        if (!isApplicationUrl(request.url)) return new Response('Not found', { status: 404 })
        const pathname = decodeURIComponent(url.pathname)
        let file = resolve(renderer, `.${pathname}`)
        const inside = relative(renderer, file)
        if (inside.startsWith('..') || isAbsolute(inside)) return new Response('Forbidden', { status: 403 })
        const info = await stat(file)
        if (info.isDirectory()) file = join(file, 'index.html')
        return net.fetch(pathToFileURL(file).toString())
    } catch {
        return new Response('Not found', { status: 404 })
    }
}

function storagePath(key) {
    const prefix = `${config.appId}:${config.apiUrl}:`
    if (typeof key !== 'string' || !key.startsWith(prefix) || key.length > prefix.length + 80)
        throw new Error('Invalid native storage key')
    return join(app.getPath('userData'), 'secure-storage', createHash('sha256').update(key).digest('hex'))
}

async function requireSecureStorage() {
    if (
        !(await safeStorage.isAsyncEncryptionAvailable()) ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    )
        throw new Error('An operating system keychain is required for native sessions')
}

const notificationChannels = createNotificationChannels({
    onStatus: (status) => send('desktop:notification-channel-status', status),
    fileFor: (account) => {
        const scope = JSON.stringify([config.apiUrl, account ?? null])
        return join(app.getPath('userData'), 'notification-channels', createHash('sha256').update(scope).digest('hex'))
    },
    encrypt: async (value) => {
        await requireSecureStorage()
        return safeStorage.encryptStringAsync(value)
    },
    decrypt: async (value) => {
        await requireSecureStorage()
        return (await safeStorage.decryptStringAsync(value)).result
    },
})

function isTaskWindowSender(event) {
    for (const win of taskWindows.values()) {
        if (!win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame) {
            return true
        }
    }
    return false
}

function authorize(event, { allowTaskWindow = false } = {}) {
    const isMain = event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame
    if ((!isMain && !(allowTaskWindow && isTaskWindowSender(event))) || !isApplicationUrl(event.senderFrame?.url))
        throw new Error('Unauthorized desktop request')
}

const sessionKey = `${config.appId}:${config.apiUrl}:session`
let localWorkloadSettingRevision = 0

function clearAccount() {
    localWorkloadSettingRevision++
    localCollector.setWorkloadManagement(false)
    accountSession.reset()
    void collector.sync(null, false)
    tray?.update()
}

const accountRequests = createAccountRequests({
    pairCollector: ({ user, enabled, taskManagement, workloadManagement }) =>
        syncPairedCollector(user, enabled, taskManagement, workloadManagement),
    setLocalWorkloadManagement: (enabled) => localCollector.setWorkloadManagement(enabled),
    onError: (error) => console.error('Could not restore the account requests', error),
})

const accountSession = createAccountSession({
    verify: createSessionVerifier({
        apiUrl: config.apiUrl,
        readToken: async () => {
            const encrypted = await readFile(storagePath(sessionKey))
            await requireSecureStorage()
            return (await safeStorage.decryptStringAsync(encrypted)).result
        },
        fetch: (url, init) => net.fetch(url, init),
    }),
    onSignedOut: (account) => {
        accountRequests.signedOut(account)
        clearAccount()
    },
    onVerified: (account) => void accountRequests.verified(account),
})
const requireAccount = accountSession.require

ipcMain.handle('native:storage:get', async (event, key) => {
    authorize(event, { allowTaskWindow: true })
    try {
        const ciphertext = await readFile(storagePath(key))
        await requireSecureStorage()
        return (await safeStorage.decryptStringAsync(ciphertext)).result
    } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
    }
})
ipcMain.handle('native:storage:set', async (event, key, value) => {
    authorize(event, { allowTaskWindow: true })
    if (typeof value !== 'string' || value.length > 16384) throw new Error('Invalid native storage value')
    const file = storagePath(key)
    await requireSecureStorage()
    await mkdir(resolve(file, '..'), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${randomUUID()}`
    try {
        await writeFile(temporary, await safeStorage.encryptStringAsync(value), { mode: 0o600 })
        await rename(temporary, file)
        if (key === sessionKey) {
            accountSession.invalidate()
            accountRequests.forget()
        }
    } finally {
        await unlink(temporary).catch(() => undefined)
    }
})
ipcMain.handle('native:storage:remove', async (event, key) => {
    authorize(event, { allowTaskWindow: true })
    if (key === sessionKey) {
        clearAccount()
        accountRequests.forget()
    }
    await unlink(storagePath(key)).catch((error) => {
        if (error.code !== 'ENOENT') throw error
    })
})
let accountWindow
function createAccountWindow(title, height) {
    accountWindow?.destroy()
    const win = new BrowserWindow({
        title,
        parent: mainWindow,
        modal: true,
        width: 580,
        height,
        webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            partition: 'nodestats-account',
        },
    })
    accountWindow = win
    win.once('closed', () => {
        if (accountWindow === win) accountWindow = undefined
    })
    return win
}

ipcMain.handle('native:email-sign-in', async (event, action, input) => {
    authorize(event)
    const result = await emailSignIn(action, input)
    if (action === 'oauth' && result.status !== 'pending' && mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindowMotion?.show()
        app.focus({ steal: true })
        mainWindow.focus()
    }
    return result
})

ipcMain.handle('native:security-check', (event) => {
    authorize(event)
    const state = randomUUID()
    const url = new URL('/native/challenge', webOrigin)
    url.search = new URLSearchParams({ desktop: '1', state }).toString()
    const win = createAccountWindow('NodeStats security check', 430)
    return new Promise((resolve, reject) => {
        win.once('closed', () => reject(new Error('Security check was cancelled.')))
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        win.webContents.on('will-navigate', (event, target) => {
            const callback = new URL(target)
            if (callback.protocol === 'https:' || (config.development && callback.origin === webOrigin)) return
            event.preventDefault()
            if (
                callback.protocol !== `${config.scheme}:` ||
                callback.host !== 'auth' ||
                callback.pathname !== '/captcha'
            )
                return
            const source = new URL(win.webContents.getURL())
            if (source.origin !== webOrigin || source.pathname.replace(/\/$/, '') !== '/native/challenge') return
            const fields = new URLSearchParams(callback.hash.slice(1))
            const token = fields.get('captcha')
            if (fields.get('state') !== state || !token || token.length > 2048) return
            resolve(token)
            win.close()
        })
        void win.loadURL(url.href).catch((error) => {
            reject(error)
            if (!win.isDestroyed()) win.close()
        })
    })
})

ipcMain.handle('native:open-account', async (event, value) => {
    authorize(event)
    const url = new URL(externalUrl(value))
    if (
        url.origin !== webOrigin ||
        !(
            ['/login', '/register', '/forgot-password'].includes(url.pathname) ||
            /^\/api\/auth\/reset-password\/[A-Za-z0-9_-]+$/.test(url.pathname)
        )
    )
        throw new Error('Invalid account URL')
    const win = createAccountWindow('NodeStats account', 760)
    const handleCallback = (target) => {
        const callback = new URL(target)
        if (
            callback.protocol !== config.scheme + ':' ||
            callback.hostname !== 'auth' ||
            !['/callback', '/reset'].includes(callback.pathname) ||
            new URL(win.webContents.getURL()).origin !== webOrigin
        )
            return false
        deepLink(target)
        win.close()
        return true
    }
    win.webContents.setWindowOpenHandler(({ url }) => {
        handleCallback(url)
        return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, target) => {
        if (handleCallback(target) || !['http:', 'https:'].includes(new URL(target).protocol)) event.preventDefault()
    })
    try {
        await win.loadURL(url.href)
    } catch (error) {
        if (!win.isDestroyed()) win.close()
        throw error
    }
})
ipcMain.handle('native:open-external', async (event, url) => {
    authorize(event, { allowTaskWindow: true })
    await shell.openExternal(externalUrl(url))
})
ipcMain.handle('native:get-launch-url', (event) => {
    authorize(event)
    linksReady = true
    return applicationLinks.next()
})

ipcMain.handle('desktop:update-status', (event) => {
    authorize(event)
    return updater.status()
})
ipcMain.handle('desktop:copy-workspace-link', (event, href) => {
    authorize(event)
    if (typeof href !== 'string' || href.length > 8192) throw new Error('Invalid workspace link')
    const url = new URL(href)
    const local = url.protocol === config.scheme + ':' && url.host === 'workspace' && ['', '/'].includes(url.pathname)
    const paired = url.origin === webOrigin && /^\/user\/[^/]+$/.test(url.pathname)
    if ((!local && !paired) || url.username || url.password || url.hash) throw new Error('Invalid workspace link')
    clipboard.writeText(url.href)
})
const metricsExportFilters = new Map([
    ['nodestats-events.csv', { name: 'CSV', extensions: ['csv'] }],
    ['nodestats-history.csv', { name: 'CSV', extensions: ['csv'] }],
    ['nodestats-history.json', { name: 'JSON', extensions: ['json'] }],
    ['nodestats-chart.prom', { name: 'Prometheus text', extensions: ['prom'] }],
    ['nodestats-local.prom', { name: 'Prometheus text', extensions: ['prom'] }],
])
ipcMain.handle('desktop:save-metrics-export', async (event, name, text) => {
    authorize(event)
    const filter = metricsExportFilters.get(name)
    if (!filter || typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 32 * 1024 * 1024) {
        throw new Error('Invalid metrics export')
    }
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save metrics export',
        defaultPath: name,
        filters: [filter],
    })
    if (result.canceled || !result.filePath) return false
    await writeFile(result.filePath, text, { mode: 0o600 })
    return true
})
const saveSnapshotArchive = createSnapshotSaver({
    showSaveDialog: (...dialogArguments) => dialog.showSaveDialog(...dialogArguments),
    writeFile,
    window: () => mainWindow,
})
ipcMain.handle('desktop:save-snapshot-archive', (event, name, data) => {
    authorize(event)
    return saveSnapshotArchive(name, data)
})
ipcMain.handle('desktop:query-prometheus', (event, url) => {
    authorize(event)
    return queryPrometheus(url)
})
let prometheusAlerts
ipcMain.handle('desktop:prometheus-alerts', (event, request) => {
    authorize(event)
    if (!prometheusAlerts) throw new Error('Prometheus alerts are still starting.')
    return prometheusAlerts.request(request)
})
ipcMain.handle('desktop:download-update', (event) => {
    authorize(event)
    return updater.download()
})
ipcMain.handle('desktop:install-update', (event) => {
    authorize(event)
    return updater.confirmInstall(mainWindow)
})

ipcMain.handle('desktop:tray', async (event, input) => {
    authorize(event)
    const verified = input?.signedIn ? await requireAccount().catch(() => null) : null
    if (verified !== null && verified !== input.account) throw new Error('Invalid account')
    tray?.update(normalizeSnapshot(input, trayConnection(input, verified, accountSession.status())))
})

async function authorizeNotificationAccount(event, account) {
    authorize(event)
    if (account === undefined) return
    if (typeof account !== 'string' || (await requireAccount()) !== account) throw new Error('Invalid account')
}

ipcMain.handle('desktop:notification-channels', async (event, account) => {
    await authorizeNotificationAccount(event, account)
    return notificationChannels.get(account)
})
ipcMain.handle('desktop:save-notification-channel', async (event, account, channel, input) => {
    await authorizeNotificationAccount(event, account)
    return notificationChannels.save(account, channel, input)
})
ipcMain.handle('desktop:test-notification-channel', async (event, account, channel) => {
    await authorizeNotificationAccount(event, account)
    return notificationChannels.test(account, channel)
})
ipcMain.handle('desktop:notify-alerts', async (event, account, alerts, options) => {
    await authorizeNotificationAccount(event, account)
    if (!Array.isArray(alerts)) throw new Error('Invalid alerts')
    const valid = alerts
        .slice(0, 256)
        .filter(
            (alert) =>
                typeof alert?.id === 'string' &&
                /^[a-z0-9_-]{1,128}$/i.test(alert.id) &&
                (account || alert.id === 'this-machine') &&
                typeof alert.title === 'string' &&
                typeof alert.body === 'string',
        )
        .map(({ id, name, rule, status, at, title, body }) => ({
            id,
            ...(typeof name === 'string' && { name: name.slice(0, 128) }),
            ...(typeof rule === 'string' && { rule: rule.slice(0, 160) }),
            ...((status === 'firing' || status === 'resolved') && { status }),
            ...(Number.isFinite(at) && { at }),
            title: title.slice(0, 100),
            body: body.slice(0, 500),
        }))
    const collectorStatus = collector.status()
    const pairedId = account && collectorStatus.account === account ? collectorStatus.nodeId : undefined
    const deliveryAlerts = pairedId
        ? valid.map((alert) => {
              if (alert.id === 'this-machine') return { ...alert, aliasIds: [pairedId] }
              if (alert.id === pairedId) return { ...alert, aliasIds: ['this-machine'] }
              return alert
          })
        : valid
    if (options?.channels !== false) publishAlertBatch(account, deliveryAlerts)
    showAlertBatch(valid, {
        title: 'NodeStats alerts',
        body: valid.length + ' host alerts. Open your alert inbox for details.',
        path: '/desktop#alert-inbox',
    })
})
ipcMain.handle('desktop:shortcut', (event, enabled) => {
    authorize(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid shortcut settings')
    if (!enabled) {
        globalShortcut.unregister(accelerator)
        return false
    }
    if (!tray) return false
    return globalShortcut.isRegistered(accelerator) || globalShortcut.register(accelerator, tray.openPanel)
})
ipcMain.handle('desktop:test-notification', (event) => {
    authorize(event)
    return showNotification({ title: 'NodeStats', body: 'Desktop notifications are working.' })
})
ipcMain.handle('desktop:collector', async (event, user, enabled, taskManagement, workloadManagement = false) => {
    authorize(event)
    if (user !== null && (await requireAccount()) !== user) throw new Error('Invalid account')
    if (
        (user !== null && (typeof user !== 'string' || user.length < 1 || user.length > 128)) ||
        typeof enabled !== 'boolean' ||
        typeof taskManagement !== 'boolean' ||
        typeof workloadManagement !== 'boolean'
    )
        throw new Error('Invalid collector settings')
    accountRequests.rememberCollector(user === null ? null : { user, enabled, taskManagement, workloadManagement })
    return syncPairedCollector(user, enabled, taskManagement, workloadManagement)
})
ipcMain.handle('desktop:collector-status', async (event) => {
    authorize(event)
    await requireAccount()
    return collector.status()
})
async function agentSettingsAccount() {
    if (accountSession.status() === 'signed-out') return null
    return requireAccount().catch(() => null)
}
ipcMain.handle('desktop:agent-settings-read', async (event) => {
    authorize(event)
    return agentSettings.read(await agentSettingsAccount())
})
ipcMain.handle('desktop:agent-settings-apply', async (event, patch) => {
    authorize(event)
    const result = await agentSettings.apply(await agentSettingsAccount(), patch)
    if (result.ok) await restartCollectorsForSettings(result.restart)
    return result
})
ipcMain.handle('desktop:local-collection', (event, enabled) => {
    authorize(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid collection setting')
    localCollector.setEnabled(enabled)
    if (!enabled) overlay.push(undefined)
    publishOverlay()
})
ipcMain.handle('desktop:local-refresh-interval', (event, intervalMs) => {
    authorize(event)
    if (intervalMs !== null && (!Number.isInteger(intervalMs) || intervalMs < 10 || intervalMs > 60_000)) {
        throw new Error('Refresh interval must be between 0.01 and 60 seconds')
    }
    lastLocalRefreshSetAt = Date.now()
    if (intervalMs === configuredLocalRawMs) return configuredLocalIntervalMs
    configuredLocalRawMs = intervalMs
    configuredLocalIntervalMs = intervalMs ?? normalSampleIntervalMs
    localCollector.setIntervalMs(configuredLocalIntervalMs)
    broadcastToTaskWindows('desktop:local-refresh-interval', intervalMs)
    return configuredLocalIntervalMs
})
ipcMain.handle('desktop:workspace-visible', (event) => {
    authorize(event)
    return mainWindow.isVisible() && !mainWindow.isMinimized()
})
ipcMain.handle('desktop:local-snapshot', (event) => {
    authorize(event, { allowTaskWindow: true })
    return localCollector.snapshot()
})
ipcMain.handle('desktop:local-summary', (event) => {
    authorize(event, { allowTaskWindow: true })
    return localCollector.summary()
})
ipcMain.handle('desktop:local-series', (event, start, end, keys, relative) => {
    authorize(event)
    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        end > Date.now() + 60_000 ||
        end - start > 30 * 86_400_000 ||
        !Array.isArray(keys) ||
        keys.length < 1 ||
        keys.length > 24 ||
        !keys.every((key) => typeof key === 'string' && /^[a-zA-Z0-9_.:-]{1,220}$/.test(key)) ||
        typeof relative !== 'boolean'
    )
        throw new Error('Invalid local history window')
    return localCollector.series(start, end, keys, relative)
})
const localWorkloadTarget = /^workload[.](docker|kubernetes)[.][a-f0-9]{12,64}$/
ipcMain.handle('desktop:local-workload-management', async (event, enabled) => {
    authorize(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid local workload setting')
    const revision = ++localWorkloadSettingRevision
    localCollector.setWorkloadManagement(false)
    accountRequests.rememberLocalWorkloadManagement(null)
    if (!enabled) return
    const account = await requireAccount()
    if (revision !== localWorkloadSettingRevision) return
    localCollector.setWorkloadManagement(true)
    accountRequests.rememberLocalWorkloadManagement(account)
})
ipcMain.handle('desktop:local-workload-actions', async (event, target, operation) => {
    authorize(event)
    if (typeof target !== 'string' || !localWorkloadTarget.test(target)) throw new Error('Invalid local workload')
    if (operation === undefined) return localCollector.workloadActions(target)
    if (!['start', 'stop', 'restart', 'logs'].includes(operation)) throw new Error('Invalid workload action')
    await requireAccount()
    return localCollector.runWorkloadAction(target, operation)
})
ipcMain.handle('desktop:local-tasks', (event) => {
    authorize(event, { allowTaskWindow: true })
    return localCollector.tasks()
})
ipcMain.handle('desktop:local-process-history', (event, from, to, name, limit) => {
    authorize(event, { allowTaskWindow: true })
    if (
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < 0 ||
        to <= from ||
        to > Date.now() + 60_000 ||
        to - from > 30 * 86_400_000 ||
        (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 120)) ||
        (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200))
    )
        throw new Error('Invalid local process history query')
    return localCollector.processHistory(from, to, name?.trim(), limit)
})
ipcMain.handle('desktop:local-alert-evidence', (event, alerts) => {
    authorize(event)
    if (!Array.isArray(alerts) || alerts.length > 256) throw new Error('Invalid alerts')
    // Fails open per alert: a missing or failing history store returns the alerts unchanged.
    return attachLocalAlertEvidence(alerts, { store: localCollector })
})
ipcMain.handle('desktop:local-force-quit', (event, pid, started) => {
    authorize(event, { allowTaskWindow: true })
    if (
        !Number.isInteger(pid) ||
        pid < 2 ||
        pid > 2147483647 ||
        typeof started !== 'string' ||
        !/^\d{1,24}$/.test(started)
    )
        throw new Error('Invalid process')
    return localCollector.forceQuit(pid, started)
})
const validProcessActions = new Set(['quit', 'forceQuit', 'suspend', 'resume', 'setPriority'])
const validProcessScopes = new Set(['process', 'tree'])
const validProcessPriorities = new Set(['low', 'belowNormal', 'normal'])
ipcMain.handle('desktop:local-process-action', (event, input) => {
    authorize(event, { allowTaskWindow: true })
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid process action')
    const { pid, started, action, scope = 'process', priority } = input
    if (
        !Number.isInteger(pid) ||
        pid < 2 ||
        pid > 2147483647 ||
        typeof started !== 'string' ||
        !/^\d{1,24}$/.test(started)
    )
        throw new Error('Invalid process')
    if (typeof action !== 'string' || !validProcessActions.has(action)) throw new Error('Invalid process action')
    if (typeof scope !== 'string' || !validProcessScopes.has(scope)) throw new Error('Invalid process action scope')
    if (action === 'setPriority') {
        if (typeof priority !== 'string' || !validProcessPriorities.has(priority)) {
            throw new Error('Invalid priority level')
        }
    } else if (priority !== undefined) {
        throw new Error('Priority is only allowed for setPriority')
    }
    return localCollector.processAction({ pid, started, action, scope, ...(priority ? { priority } : {}) })
})
ipcMain.handle('desktop:local-process-details', (event, pid, started) => {
    authorize(event, { allowTaskWindow: true })
    if (
        !Number.isInteger(pid) ||
        pid < 1 ||
        pid > 2147483647 ||
        typeof started !== 'string' ||
        !/^\d{1,24}$/.test(started)
    )
        throw new Error('Invalid process')
    return localCollector.processDetails(pid, started)
})
ipcMain.handle('desktop:local-show-process-file', async (event, pid, started) => {
    authorize(event, { allowTaskWindow: true })
    if (
        !Number.isInteger(pid) ||
        pid < 1 ||
        pid > 2147483647 ||
        typeof started !== 'string' ||
        !/^\d{1,24}$/.test(started)
    )
        throw new Error('Invalid process')
    const filePath = await localCollector.processPath(pid, started)
    if (!filePath || !isAbsolute(filePath)) return { ok: false, reason: 'Executable path is unavailable.' }
    shell.showItemInFolder(filePath)
    return { ok: true }
})
const validStartupActions = new Set(['enable', 'disable', 'start', 'stop', 'restart'])
const startupActionLabels = {
    enable: { verb: 'Enable', title: 'Enable startup item' },
    disable: { verb: 'Disable', title: 'Disable startup item' },
    start: { verb: 'Start', title: 'Start service' },
    stop: { verb: 'Stop', title: 'Stop service' },
    restart: { verb: 'Restart', title: 'Restart service' },
}
function cleanDialogLabel(raw, fallback) {
    if (typeof raw !== 'string') return fallback
    const cleaned = [...raw]
        .map((ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? ' ' : ch))
        .join('')
        .trim()
        .slice(0, 200)
    return cleaned.length > 0 ? cleaned : fallback
}
ipcMain.handle('desktop:local-startup-action', async (event, input) => {
    authorize(event, { allowTaskWindow: true })
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid startup item action')
    const { id, action, name } = input
    if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) throw new Error('Invalid startup item id')
    if (typeof action !== 'string' || !validStartupActions.has(action)) throw new Error('Invalid startup item action')
    const label = cleanDialogLabel(name, id)
    const meta = startupActionLabels[action]
    const options = {
        type: 'warning',
        buttons: ['Cancel', meta.verb],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: meta.title,
        message: `${meta.verb} "${label}"?`,
        detail:
            action === 'disable' || action === 'enable'
                ? 'NodeStats will switch this startup item without deleting it or asking for administrator rights, then re-read its live state.'
                : 'NodeStats will send this service action in your user session without asking for administrator rights, then re-read its live state.',
    }
    const { response } =
        mainWindow && !mainWindow.isDestroyed()
            ? await dialog.showMessageBox(mainWindow, options)
            : await dialog.showMessageBox(options)
    if (response !== 1) return { status: 'cancelled', itemId: id, action }
    return localCollector.startupAction(id, action)
})
const localCleanup = createLocalCleanup({
    collector: localCollector,
    confirm: async ({ title, message, detail }) => {
        const options = {
            type: 'warning',
            buttons: ['Cancel', 'Remove'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title,
            message,
            detail,
        }
        const { response } =
            mainWindow && !mainWindow.isDestroyed()
                ? await dialog.showMessageBox(mainWindow, options)
                : await dialog.showMessageBox(options)
        return response === 1
    },
})
ipcMain.handle('desktop:local-cleanup-jobs', (event) => {
    authorize(event)
    return localCleanup.jobs()
})
ipcMain.handle('desktop:local-cleanup-dry-run', (event, items) => {
    authorize(event)
    return localCleanup.dryRun(items)
})
ipcMain.handle('desktop:local-cleanup-execute', (event, dryRunId, items, risks) => {
    authorize(event)
    return localCleanup.execute(dryRunId, items, risks)
})
ipcMain.handle('desktop:local-cleanup-protections', (event) => {
    authorize(event)
    return localCleanup.protections()
})
ipcMain.handle('desktop:local-cleanup-add-protection', (event, input) => {
    authorize(event)
    return localCleanup.addProtection(input)
})
ipcMain.handle('desktop:local-cleanup-remove-protection', (event, id) => {
    authorize(event)
    return localCleanup.removeProtection(id)
})
ipcMain.handle('desktop:local-cleanup-history', (event) => {
    authorize(event)
    return localCleanup.history()
})
ipcMain.handle('desktop:local-cleanup-suggestions', (event) => {
    authorize(event)
    return localCleanup.suggestions()
})
ipcMain.handle('desktop:local-cleanup-record-untick', (event, input) => {
    authorize(event)
    return localCleanup.recordUntick(input)
})
ipcMain.handle('desktop:local-cleanup-dismiss-suggestion', (event, id) => {
    authorize(event)
    return localCleanup.dismissSuggestion(id)
})
function nativeConfirm(actionLabel) {
    return async ({ title, message, detail }) => {
        const options = {
            type: 'warning',
            buttons: ['Cancel', actionLabel],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title,
            message,
            detail,
        }
        const { response } =
            mainWindow && !mainWindow.isDestroyed()
                ? await dialog.showMessageBox(mainWindow, options)
                : await dialog.showMessageBox(options)
        return response === 1
    }
}
const localBenchmark = createLocalBenchmark({ collector: localCollector, confirm: nativeConfirm('Run') })
const localBenchmarkSchedule = createBenchmarkSchedule({
    store: createScheduleStore({ directory: () => app.getPath('userData') }),
    run: () => localBenchmark.startScheduled(),
    isBusy: () => localBenchmark.isBusy(),
    powerMonitor: () => electron.powerMonitor,
    confirm: nativeConfirm('Turn on'),
    duration: formatDuration(standardBudgetMs),
})
ipcMain.handle('desktop:local-benchmark-runs', (event) => {
    authorize(event)
    return localBenchmark.runs()
})
ipcMain.handle('desktop:local-benchmark-start', (event, input) => {
    authorize(event)
    return localBenchmark.start(input)
})
ipcMain.handle('desktop:local-benchmark-cancel', (event, runId) => {
    authorize(event)
    return localBenchmark.cancel(runId)
})
ipcMain.handle('desktop:local-benchmark-schedule', (event) => {
    authorize(event)
    return localBenchmarkSchedule.get()
})
ipcMain.handle('desktop:local-benchmark-set-schedule', (event, patch) => {
    authorize(event)
    return localBenchmarkSchedule.set(patch)
})
ipcMain.handle('desktop:open-task-manager', async (event, input) => {
    authorize(event)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid Task Manager target')
    const local = input.local === true
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (local ? id !== 'this-machine' : !uuidRe.test(id)) throw new Error('Invalid Task Manager node ID')
    const cleanText = (value, max) =>
        typeof value === 'string'
            ? [...value]
                  .filter((char) => char.charCodeAt(0) >= 32)
                  .join('')
                  .trim()
                  .slice(0, max)
            : ''
    const name = cleanText(input.name, 120)
    if (!name) throw new Error('Invalid Task Manager node name')
    const platform = ['linux', 'macos', 'windows'].includes(input.platform) ? input.platform : undefined
    const osVersion = cleanText(input.osVersion, 120)
    const arch = cleanText(input.arch, 40)
    const refreshIntervalMs =
        input.refreshIntervalMs == null
            ? null
            : Number.isInteger(input.refreshIntervalMs) &&
                input.refreshIntervalMs >= 10 &&
                input.refreshIntervalMs <= 60_000
              ? input.refreshIntervalMs
              : null

    const tab = ['processes', 'startup', 'history'].includes(input.tab) ? input.tab : undefined
    const at = typeof input.at === 'string' && Number.isFinite(Date.parse(input.at)) ? input.at : undefined

    const params = new URLSearchParams({ node: id, name })
    if (local) params.set('local', '1')
    if (platform) params.set('platform', platform)
    if (osVersion) params.set('osVersion', osVersion)
    if (arch) params.set('arch', arch)
    if (refreshIntervalMs != null) params.set('refreshMs', String(refreshIntervalMs))
    if (tab) params.set('tab', tab)
    if (at) params.set('at', at)
    const targetUrl = appOrigin + '/tasks/?' + params.toString()

    const key = local ? 'this-machine' : id.toLowerCase()
    const existing = taskWindows.get(key)
    if (existing && !existing.isDestroyed()) {
        if (tab || at) await existing.loadURL(targetUrl)
        if (existing.isMinimized()) existing.restore()
        existing.show()
        existing.focus()
        return
    }

    const win = new BrowserWindow({
        width: 1120,
        height: 760,
        minWidth: 740,
        minHeight: 500,
        title: `${name} — Task Manager`,
        backgroundColor: '#121316',
        show: false,
        webPreferences: {
            preload: resolve(__dirname, 'preload.cjs'),
            additionalArguments: ['--nodestats-task-window'],
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
        },
    })
    taskWindows.set(key, win)
    attachExternalHandlers(win)
    win.once('ready-to-show', () => {
        if (!win.isDestroyed()) win.show()
    })
    win.on('closed', () => {
        if (taskWindows.get(key) === win) taskWindows.delete(key)
    })
    await win.loadURL(targetUrl)
})
function overlaySettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Array.isArray(settings.metrics))
        throw new Error('Invalid Performance Monitor settings')
    return settings
}
ipcMain.handle('desktop:overlay-status', async (event) => {
    authorize(event, { allowTaskWindow: true })
    await probeOverlay()
    return overlayStatus(overlay.status())
})
ipcMain.handle('desktop:overlay-screen-access', async (event, action) => {
    authorize(event)
    if (process.platform !== 'darwin') return
    if (action === 'settings') {
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
        return
    }
    if (action !== 'check' && action !== 'request') throw new Error('Unknown screen access action')
    return overlay.screenAccess(action === 'request')
})
ipcMain.handle('desktop:overlay-applications', async (event) => {
    authorize(event)
    await probeOverlay()
    return overlayStatus(overlay.status()).supported ? overlay.listApplications() : {}
})
ipcMain.handle('desktop:overlay-launch', async (event, settings) => {
    authorize(event)
    await probeOverlay()
    const status = overlayStatus(overlay.status())
    const next = overlaySettings(settings)
    if (!status.supported) return status
    if (status.applicationTargeting === false && next.application) {
        return { ...status, error: 'Choose All applications for this Wayland session.' }
    }
    return overlayStatus(await overlayController.launch(next))
})
ipcMain.handle('desktop:overlay-stop', async (event) => {
    authorize(event)
    return overlayStatus(await overlayController.stop())
})
ipcMain.handle('desktop:overlay-configure', async (event, settings) => {
    authorize(event)
    await overlayController.configure(overlaySettings(settings))
})
ipcMain.handle('desktop:open-quick-panel', (event) => {
    authorize(event)
    tray?.openPanel()
})
ipcMain.handle('desktop:tray-status', async (event) => {
    authorize(event)
    await tray?.ready()
    return { iconVisible: tray?.iconVisible() ?? false, host: tray?.hostState() ?? 'unknown' }
})
ipcMain.on('tray:action', (event, action, id) => {
    if (tray?.owns(event)) tray.action(action, id)
})
ipcMain.on('tray:resize', (event, height) => {
    if (tray?.owns(event)) tray.resize(height)
})
ipcMain.on('tray:close', (event) => {
    if (tray?.owns(event)) tray.closePanel()
})
ipcMain.on('tray:intent', (event, intent) => {
    if (tray?.owns(event)) tray.intent(intent)
})
ipcMain.handle('desktop:panel-details', (event, details) => {
    authorize(event)
    return tray?.setDetails(details) ?? false
})

function attachExternalHandlers(win) {
    win.webContents.setWindowOpenHandler(({ url }) => {
        try {
            void shell.openExternal(externalUrl(url)).catch(() => undefined)
        } catch {
            // Reject privileged or unsupported external protocols.
        }
        return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
        if (isApplicationUrl(url)) return
        event.preventDefault()
        try {
            void shell.openExternal(externalUrl(url)).catch(() => undefined)
        } catch {
            // Keep the application renderer on its packaged origin.
        }
    })
}

async function createWindow(path = '/', show = true) {
    mainWindow = new BrowserWindow({
        width: 1180,
        height: 800,
        minWidth: 360,
        minHeight: 540,
        show: false,
        webPreferences: {
            preload: resolve(__dirname, 'preload.cjs'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            backgroundThrottling: false,
        },
    })
    mainWindowMotion = createWindowMotion(
        mainWindow,
        () => systemPreferences.getAnimationSettings().prefersReducedMotion,
    )
    if (show) mainWindow.once('ready-to-show', () => mainWindowMotion?.show())
    attachExternalHandlers(mainWindow)
    const publishVisibility = () => {
        const visible = mainWindow.isVisible() && !mainWindow.isMinimized()
        mainWindow.webContents.setBackgroundThrottling(!visible)
        send('desktop:workspace-visible', visible)
    }
    for (const event of ['show', 'hide', 'minimize', 'restore', 'focus']) mainWindow.on(event, publishVisibility)
    mainWindow.on('close', (event) => {
        if (quitting || !tray) return
        event.preventDefault()
        if (tray.iconVisible()) mainWindowMotion?.hide()
        else mainWindow.minimize()
    })
    mainWindow.webContents.on('render-process-gone', () => {
        linksReady = false
        clearAccount()
    })
    mainWindow.on('closed', () => {
        mainWindow = undefined
        mainWindowMotion = undefined
        linksReady = false
    })
    await mainWindow.loadURL(appOrigin + path)
}

app.whenReady().then(async () => {
    localBenchmarkSchedule.start()
    prometheusAlerts = createPrometheusAlerts({
        filename: join(app.getPath('userData'), 'prometheus-alerts.json'),
        getAccount: async () => (existsSync(storagePath(sessionKey)) ? requireAccount() : null),
        notify: (fired) => {
            const byAccount = new Map()
            const alerts = fired.map(({ account, name, value }) => {
                const alert = { title: name, body: 'Prometheus alert firing · ' + value, path: '/prometheus/' }
                const accountAlerts = byAccount.get(account) ?? []
                accountAlerts.push(alert)
                byAccount.set(account, accountAlerts)
                return alert
            })
            for (const [account, accountAlerts] of byAccount) publishAlertBatch(account ?? undefined, accountAlerts)
            showAlertBatch(alerts, {
                title: 'Prometheus alerts',
                body: fired.length + ' rules are firing. Open Prometheus for details.',
                path: '/prometheus/',
            })
        },
    })
    prometheusAlerts.start()
    if (app.isPackaged) app.setAsDefaultProtocolClient(config.scheme)
    protocol.handle('app', serve)
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        if (!isApplicationUrl(details.url)) return callback({ responseHeaders: details.responseHeaders })
        callback({
            responseHeaders: {
                ...details.responseHeaders,
                'Content-Security-Policy': [
                    `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${apiOrigin} ${socketOrigin}; img-src 'self' data: blob: https: ${apiOrigin}; font-src 'self' data:; frame-src ${apiOrigin}; object-src 'none'; base-uri 'none'; form-action 'self' ${webOrigin}`,
                ],
            },
        })
    })
    try {
        tray = createTray({
            root,
            app,
            open: openWorkspace,
            hud: overlayController,
            onPanelVisibility: (visible) => send('desktop:tray-panel-visible', visible),
            onIntent: deliverPanelIntent,
        })
    } catch (error) {
        console.error('Could not create system tray', error)
    }
    applicationMenu = installApplicationMenu({
        Menu,
        MenuItem,
        platform: process.platform,
        hud: overlayController,
        openPanel: () => tray?.openPanel(),
    })
    throttleMonitor.start()
    overlayController.restore().catch((error) => console.error('Could not restore the Performance Monitor', error))
    await Promise.race([tray?.ready(), new Promise((done) => setTimeout(done, trayProbeBudgetMs))])
    const background = startup.isStartupLaunch(app)
    try {
        startup.registerStartup(app, config.bundleId)
    } catch (error) {
        console.warn('Could not enable NodeStats at login', error)
    }
    updater.start()
    await createWindow('/', !background || !tray?.iconVisible() || applicationLinks.hasPending())
    initialized = true
})

app.on('activate', () => {
    if (!initialized) return
    void updater.check()
    if (!tray?.isPanelOpen() && (!mainWindowMotion?.isOpen() || mainWindow?.isMinimized())) openWorkspace('/')
})
app.on('window-all-closed', () => app.quit())

app.on('before-quit', () => {
    quitting = true
    updater.stop()
    prometheusAlerts?.stop()
    for (const win of taskWindows.values()) {
        if (!win.isDestroyed()) win.destroy()
    }
    taskWindows.clear()
    if (app.isReady()) session.defaultSession.flushStorageData()
    tray?.dispose()
    overlay.close()
    throttleMonitor.stop()
    localBenchmarkSchedule.stop()
    localCollector.close()
    void collector.stop()
})

app.on('will-quit', () => globalShortcut.unregister(accelerator))
