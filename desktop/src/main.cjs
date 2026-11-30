/* eslint-disable @typescript-eslint/no-require-imports -- Electron's main process uses CommonJS. */
const { createHash, randomUUID } = require('node:crypto')
const { existsSync, readFileSync } = require('node:fs')
const { mkdir, readFile, rename, stat, unlink, writeFile } = require('node:fs/promises')
const { dirname, isAbsolute, join, relative, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const {
    app,
    BrowserWindow,
    clipboard,
    dialog,
    globalShortcut,
    ipcMain,
    net,
    Notification,
    protocol,
    safeStorage,
    session,
    shell,
    systemPreferences,
} = require('electron')

const { createCollector, collectorExecutable } = require('./collector.cjs')
const { createLocalCollector } = require('./local-collector.cjs')
const { createOverlayManager } = require('./overlay-manager.cjs')
const { createTray, normalizeSnapshot } = require('./tray.cjs')
const { createAlertMonitor } = require('./alert-monitor.cjs')
const { createDeepLinks } = require('./deep-links.cjs')
const { createEmailSignIn } = require('./email-sign-in.cjs')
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
    appId: config.appId,
    origin: appOrigin,
    request: (...args) => net.fetch(...args),
})
const taskWindows = new Map()
let mainWindow
let mainWindowMotion
let linksReady = false
let tray
let quitting = false
let initialized = false
const accelerator = 'CommandOrControl+Shift+N'
const evaluateAlerts = createAlertMonitor()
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
const overlaySampleIntervalMs = 10
let configuredLocalRawMs = null
let configuredLocalIntervalMs = normalSampleIntervalMs
let lastLocalRefreshSetAt = 0
let overlayRunning = false
let lastCloudForwardAt = 0

function syncLocalInterval() {
    const target = overlayRunning
        ? Math.min(configuredLocalIntervalMs, overlaySampleIntervalMs)
        : configuredLocalIntervalMs
    localCollector.setIntervalMs(target)
}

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
        lastCloudForwardAt = 0
        syncLocalInterval()
        broadcast('desktop:local-refresh-interval', refreshIntervalMs)
    },
})

const overlayStatus = (status) => ({
    ...status,
    ...(process.platform === 'linux' && !process.env.DISPLAY
        ? {
              supported: false,
              error: 'The HUD needs an X11 display. Enable XWayland in your desktop session or sign in using an X11 session, then reopen NodeStats.',
          }
        : {}),
    collecting: localCollector.isEnabled(),
})
const overlay = createOverlayManager({
    executable: join(
        dirname(collectorExecutable(app, root)),
        process.platform === 'win32' ? 'nodestats-overlay.exe' : 'nodestats-overlay',
    ),
    publish: (status) => {
        overlayRunning = Boolean(status.running)
        syncLocalInterval()
        broadcast('desktop:overlay-status', overlayStatus(status))
    },
})

const localCollector = createLocalCollector({
    executable: collectorExecutable(app, root),
    stateDirectory: () => app.getPath('userData'),
    forward: (sample) => {
        overlay.push(sample)
        const at = Date.parse(sample?.at)
        const now = Number.isFinite(at) ? at : Date.now()
        if (lastCloudForwardAt === 0 || now - lastCloudForwardAt >= configuredLocalIntervalMs) {
            lastCloudForwardAt = now
            collector.forward(sample)
        }
    },
    server: apiOrigin,
})

function openWorkspace(path) {
    void showWorkspace(path).catch((error) => console.error('Could not open NodeStats', error))
}

function showNotification({ title, body, id }) {
    if (!Notification.isSupported()) return false
    const notification = new Notification({ title, body })
    notifications.add(notification)
    if (notifications.size > 20) notifications.delete(notifications.values().next().value)
    notification.once('click', () => {
        notifications.delete(notification)
        openWorkspace(id ? '/?node=' + encodeURIComponent(id) : '/')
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
let sessionCheck
let sessionTimer

function clearAccount() {
    sessionCheck = undefined
    clearTimeout(sessionTimer)
    void collector.sync(null, false)
    tray?.update()
    evaluateAlerts({ signedIn: false })
}

async function verifyAccount() {
    const encrypted = await readFile(storagePath(sessionKey))
    await requireSecureStorage()
    const { result: token } = await safeStorage.decryptStringAsync(encrypted)
    const response = await net.fetch(config.apiUrl.replace(/\/$/, '') + '/auth/get-session', {
        headers: { Authorization: 'Bearer ' + token },
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error('Log in to connect to your NodeStats account')
    const data = await response.json()
    const expires = Date.parse(data?.session?.expiresAt)
    if (!data?.user?.id || !(expires > Date.now())) throw new Error('Log in to connect to your NodeStats account')
    return { id: data.user.id, until: Math.min(expires, Date.now() + 60000) }
}

async function requireAccount() {
    const check = (sessionCheck ??= verifyAccount())
    try {
        const account = await check
        if (sessionCheck !== check || account.until <= Date.now())
            throw new Error('Log in to connect to your NodeStats account')
        clearTimeout(sessionTimer)
        sessionTimer = setTimeout(() => {
            sessionCheck = undefined
            void requireAccount().catch(() => undefined)
        }, account.until - Date.now())
        return account.id
    } catch {
        if (sessionCheck === check) clearAccount()
        throw new Error('Log in to connect to your NodeStats account')
    }
}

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
        if (key === sessionKey) sessionCheck = undefined
    } finally {
        await unlink(temporary).catch(() => undefined)
    }
})
ipcMain.handle('native:storage:remove', async (event, key) => {
    authorize(event, { allowTaskWindow: true })
    if (key === sessionKey) clearAccount()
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

ipcMain.handle('native:email-sign-in', (event, action, input) => {
    authorize(event)
    return emailSignIn(action, input)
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
ipcMain.handle('desktop:save-metrics-export', async (event, name, text) => {
    authorize(event)
    if (
        !['nodestats-history.csv', 'nodestats-local.prom'].includes(name) ||
        typeof text !== 'string' ||
        Buffer.byteLength(text, 'utf8') > 32 * 1024 * 1024
    ) {
        throw new Error('Invalid metrics export')
    }
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save metrics export',
        defaultPath: name,
        filters: [{ name: name.endsWith('.csv') ? 'CSV' : 'Prometheus text', extensions: [name.split('.').pop()] }],
    })
    if (!result.canceled && result.filePath) await writeFile(result.filePath, text, { mode: 0o600 })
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
    if (input?.signedIn) {
        if ((await requireAccount()) !== input.account) throw new Error('Invalid account')
    }
    const state = normalizeSnapshot(input)
    tray?.update(state)
    const alerts = evaluateAlerts(state).filter((alert) => alert.status === 'firing')
    if (alerts.length > 3) {
        showNotification({
            title: 'NodeStats alerts',
            body: `${alerts.length} host alerts were recorded. Open your workspace for details.`,
        })
    } else for (const alert of alerts) showNotification(alert)
})
ipcMain.handle('desktop:notify-alerts', async (event, account, alerts) => {
    authorize(event)
    if (account && (await requireAccount()) !== account) throw new Error('Invalid account')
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
    if (valid.length > 3)
        showNotification({
            title: 'NodeStats alerts',
            body: valid.length + ' host alerts. Open your alert inbox for details.',
        })
    else
        for (const alert of valid)
            showNotification({ id: alert.id, title: alert.title.slice(0, 100), body: alert.body.slice(0, 500) })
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
    return collector.sync(user, enabled, taskManagement, workloadManagement)
})
ipcMain.handle('desktop:collector-status', async (event) => {
    authorize(event)
    await requireAccount()
    return collector.status()
})
ipcMain.handle('desktop:local-collection', (event, enabled) => {
    authorize(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid collection setting')
    localCollector.setEnabled(enabled)
    broadcast('desktop:overlay-status', overlayStatus(overlay.status()))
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
    lastCloudForwardAt = 0
    syncLocalInterval()
    broadcastToTaskWindows('desktop:local-refresh-interval', intervalMs)
    return configuredLocalIntervalMs
})
ipcMain.handle('desktop:local-snapshot', (event) => {
    authorize(event, { allowTaskWindow: true })
    return localCollector.snapshot()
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
ipcMain.handle('desktop:local-tasks', (event) => {
    authorize(event, { allowTaskWindow: true })
    return localCollector.tasks()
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

    const key = local ? 'this-machine' : id.toLowerCase()
    const existing = taskWindows.get(key)
    if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) existing.restore()
        existing.show()
        existing.focus()
        return
    }

    const params = new URLSearchParams({ node: id, name })
    if (local) params.set('local', '1')
    if (platform) params.set('platform', platform)
    if (osVersion) params.set('osVersion', osVersion)
    if (arch) params.set('arch', arch)
    if (refreshIntervalMs != null) params.set('refreshMs', String(refreshIntervalMs))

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
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            backgroundThrottling: false,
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
    await win.loadURL(appOrigin + '/tasks/?' + params.toString())
})
function overlaySettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Array.isArray(settings.metrics))
        throw new Error('Invalid Performance Monitor settings')
    return settings
}
ipcMain.handle('desktop:overlay-status', (event) => {
    authorize(event, { allowTaskWindow: true })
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
ipcMain.handle('desktop:overlay-applications', (event) => {
    authorize(event)
    return process.platform === 'darwin' ? overlay.listApplications() : {}
})
ipcMain.handle('desktop:overlay-launch', (event, settings) => {
    authorize(event)
    return overlayStatus(overlay.launch(overlaySettings(settings)))
})
ipcMain.handle('desktop:overlay-stop', async (event) => {
    authorize(event)
    return overlayStatus(await overlay.stop())
})
ipcMain.handle('desktop:overlay-configure', (event, settings) => {
    authorize(event)
    overlay.configure(overlaySettings(settings))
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
    mainWindow.on('close', (event) => {
        if (!quitting && tray) {
            event.preventDefault()
            mainWindowMotion?.hide()
        }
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
        tray = createTray({ root, app, open: openWorkspace })
    } catch (error) {
        console.error('Could not create system tray', error)
    }
    const background = startup.isStartupLaunch(app)
    try {
        startup.registerStartup(app, config.bundleId)
    } catch (error) {
        console.warn('Could not enable NodeStats at login', error)
    }
    updater.start()
    await createWindow('/', !background || !tray || applicationLinks.hasPending())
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
    for (const win of taskWindows.values()) {
        if (!win.isDestroyed()) win.destroy()
    }
    taskWindows.clear()
    if (app.isReady()) session.defaultSession.flushStorageData()
    overlay.close()
    localCollector.close()
    void collector.stop()
})

app.on('will-quit', () => globalShortcut.unregister(accelerator))
