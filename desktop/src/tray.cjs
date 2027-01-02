/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { execFile } = require('node:child_process')
const { join } = require('node:path')

const { createMenuBarImage } = require('./menu-bar-image.cjs')
const { createWindowMotion } = require('./window-motion.cjs')
const { displayReading, hudDimensions, presentDetails, presentPanel } = require('./workspace-panel.cjs')
const { workspaceNodePath } = require('./deep-links.cjs')
const { primaryScaleFactor, trayIconPixels } = require('./tray/dpi.cjs')
const { createIconProvider } = require('./tray/icon-renderer.cjs')
const { deriveIconSpec, iconSpecKey } = require('./tray/icon-spec.cjs')
const { detectStatusNotifierHost } = require('./tray/linux-host.cjs')
const { computePanelBounds, isUsableAnchor, pickDisplay } = require('./tray/panel-position.cjs')
const {
    buildContextMenuTemplate,
    buildMacContextMenuTemplate,
    buildStats,
    tooltipText,
} = require('./tray/presentation.cjs')
const { normalizeDetails } = require('./tray/details.cjs')
const { normalizeIntent } = require('./tray/intents.cjs')
const { localNodeId, normalizeSnapshot, trayConnection } = require('./tray/snapshot.cjs')
const { createToggleGuard } = require('./tray/toggle-guard.cjs')

const paths = { workspace: '/', connect: '/?connect=1', settings: '/desktop/', profile: '/profile/', login: '/login/' }
const panelUrl = 'app://localhost/desktop-panel/index.html'
const staleCheckIntervalMs = 30_000
const panelIdleDestroyMs = 45_000
const cursorAnchorSize = 1
const noHud = Object.freeze({ supported: false, running: false, position: '', positions: [] })
const noBounds = Object.freeze({ x: 0, y: 0, width: 0, height: 0 })

/**
 * Stands in for the tray icon when the operating system refuses to create one, so the quick panel, the shortcut
 * and the application menu keep working.
 *
 * @returns {object} A tray-shaped object whose methods do nothing.
 */
function createInertTray() {
    const nothing = () => undefined
    return {
        setToolTip: nothing,
        setImage: nothing,
        setContextMenu: nothing,
        popUpContextMenu: nothing,
        on: nothing,
        getBounds: () => noBounds,
        isDestroyed: () => true,
    }
}

/**
 * Creates the system tray, its quick panel and the platform specific presentation.
 *
 * macOS keeps the native menu bar text. Windows renders the icon from the featured node and docks the panel to the
 * taskbar edge. Linux keeps a static StatusNotifierItem icon and reports whether a host is running.
 *
 * @param {object} options Tray dependencies.
 * @param {string} options.root Desktop package root that holds the generated icons.
 * @param {{ quit(): void }} options.app Electron `app`.
 * @param {(path: string) => void} options.open Opens a workspace path in the main window.
 * @param {{
 *   state(): { supported: boolean, running: boolean, position: string, positions: { value: string, label: string }[] },
 *   toggle(): Promise<unknown>,
 *   setPosition(position: string): Promise<unknown>,
 * }} [options.hud] Performance Monitor controls shown in the tray menu.
 * @param {(visible: boolean) => void} [options.onPanelVisibility] Called when the quick panel is shown or hidden.
 * @param {(intent: object) => boolean} [options.onIntent] Hands a validated panel intent to the workspace renderer and
 * reports whether it was delivered.
 * @param {typeof import('electron')} [options.electron] Electron module, replaceable in tests.
 * @param {string} [options.platform] Operating system, replaceable in tests.
 * @param {typeof execFile} [options.run] Process launcher used to probe the Linux tray host.
 * @param {() => number} [options.now] Clock, replaceable in tests.
 * @returns {object} The tray controller.
 */
function createTray({
    root,
    app,
    open,
    hud,
    onPanelVisibility = () => undefined,
    onIntent = () => false,
    electron = require('electron'),
    platform = process.platform,
    run = execFile,
    now = Date.now,
}) {
    const { BrowserWindow, Menu, nativeImage, screen, systemPreferences, Tray } = electron
    const isMac = platform === 'darwin'
    const isWindows = platform === 'win32'
    const generated = join(root, '.generated')
    const staticIcon = nativeImage.createFromPath(join(generated, isMac ? 'trayTemplate.png' : 'tray.png'))
    if (isMac) staticIcon.setTemplateImage(true)
    let tray
    try {
        tray = new Tray(staticIcon)
    } catch (error) {
        console.error('Could not create the tray icon', error)
        tray = createInertTray()
    }
    const iconCreated = !tray.isDestroyed()
    const updateMenuBar = isMac && createMenuBarImage({ nativeImage, BrowserWindow, icon: staticIcon, tray })
    const icons = isWindows ? createIconProvider({ nativeImage }) : undefined
    const toggleGuard = createToggleGuard({ now })
    let panel
    let panelMotion
    let panelDestroyTimer
    let loading
    let state = normalizeSnapshot()
    let published = state
    let receivedAt = now()
    let contentHeight = 1
    let fingerprint
    let shownIcon
    let shownTooltip
    let readings = ''
    let panelAnchor = null
    let openCard = null
    let details = null
    let hostState = platform === 'linux' ? 'unknown' : 'not-applicable'

    function nodeLink(id) {
        return workspaceNodePath({ nodeId: id, account: id === localNodeId ? null : published.account })
    }

    function hudView() {
        const { supported, running } = hud?.state() ?? noHud
        return { supported, running }
    }

    function panelState() {
        return { ...state, hud: hudView() }
    }

    function pushState() {
        if (panelMotion?.isOpen()) panel.webContents.send('tray:state', panelState())
    }

    function pushDetails() {
        if (panel && !panel.isDestroyed()) panel.webContents.send('tray:details', details && presentDetails(details))
    }

    function showUnavailable(nodeId, message) {
        if (nodeId !== openCard) return
        details = { nodeId, status: 'unavailable', message }
        pushDetails()
    }

    function releaseCard() {
        const released = openCard !== null
        openCard = null
        details = null
        if (released) onIntent({ kind: 'details', nodeId: null })
    }

    function selectCard(nodeId) {
        const known = nodeId !== null && state.nodes.some(({ id }) => id === nodeId)
        openCard = known ? nodeId : null
        details = null
        pushDetails()
        if (!onIntent({ kind: 'details', nodeId: openCard }) && openCard) {
            showUnavailable(openCard, 'Open the NodeStats window to load details.')
        }
    }

    function deliver(intent, failure) {
        if (!onIntent(intent)) showUnavailable(intent.nodeId, failure)
    }

    function isListed(nodeId) {
        return state.nodes.some(({ id }) => id === nodeId)
    }

    function handleIntent(raw) {
        const intent = normalizeIntent(raw)
        if (!intent) return
        if (intent.kind === 'hud') {
            void hud?.toggle().catch(logFailure('Could not toggle the Performance Monitor'))
        } else if (intent.kind === 'details') {
            selectCard(intent.nodeId)
        } else if (intent.kind === 'snooze') {
            if (state.snoozeAvailable && (intent.nodeId === undefined || isListed(intent.nodeId))) onIntent(intent)
        } else if (isListed(intent.nodeId)) {
            deliver(intent, 'Open the NodeStats window to run this action.')
        }
    }

    function acceptDetails(raw) {
        const next = normalizeDetails(raw)
        if (!next || next.nodeId !== openCard || !panelMotion?.isOpen()) return false
        details = next
        pushDetails()
        return true
    }

    function refreshHud() {
        refreshMenu()
        pushState()
    }

    function action(name, id) {
        if (name === 'quit') return app.quit()
        closePanel()
        if (name === 'node' && state.nodes.some((node) => node.id === id)) {
            const link = nodeLink(id)
            if (link) open(link)
        } else if (Object.hasOwn(paths, name)) {
            open(paths[name])
        }
    }

    function logFailure(message) {
        return (error) => console.error(message, error)
    }

    const handlers = {
        onAction: action,
        onOpenPanel: () => openPanel({ nearCursor: true }),
        onToggleHud: () => void hud?.toggle().catch(logFailure('Could not toggle the Performance Monitor')),
        onSelectHudPosition: (position) =>
            void hud?.setPosition(position).catch(logFailure('Could not move the Performance Monitor')),
        onSnooze: () => handleIntent({ kind: 'snooze' }),
    }

    function cursorAnchor() {
        const { x, y } = screen.getCursorScreenPoint()
        return { x, y, width: cursorAnchorSize, height: cursorAnchorSize }
    }

    function resolveAnchor({ clickBounds, nearCursor }) {
        if (isMac) return tray.getBounds()
        if (isUsableAnchor(clickBounds)) return clickBounds
        const bounds = isWindows ? tray.getBounds() : noBounds
        if (isUsableAnchor(bounds)) return bounds
        return nearCursor ? cursorAnchor() : null
    }

    function layoutPanel() {
        const anchor = isMac ? tray.getBounds() : panelAnchor
        const dimensions = hudDimensions[state.hudSize]
        panel.setBounds(
            computePanelBounds({
                platform,
                anchor,
                display: pickDisplay(screen, anchor),
                desired: { width: dimensions.width, height: contentHeight },
            }),
        )
    }

    function refreshIcon() {
        if (!icons) return
        const scale = primaryScaleFactor(screen)
        const spec = deriveIconSpec(published, { now: now(), receivedAt })
        const key = `${trayIconPixels(scale)}@${scale}|${iconSpecKey(spec)}`
        if (key === shownIcon) return
        shownIcon = key
        try {
            tray.setImage(icons.imageFor(spec, trayIconPixels(scale), scale))
        } catch (error) {
            console.error('Could not draw the NodeStats tray icon', error)
            tray.setImage(staticIcon)
        }
    }

    function refreshMenu() {
        if (isMac) return
        const template = buildContextMenuTemplate({ display: state, readings, hud: hud?.state() ?? noHud, handlers })
        tray.setContextMenu(Menu.buildFromTemplate(template))
    }

    function update(next = normalizeSnapshot()) {
        published = next
        receivedAt = now()
        refreshIcon()
        const display = presentPanel(next)
        const serialized = JSON.stringify(display)
        if (fingerprint === serialized) return
        fingerprint = serialized
        const sizeChanged = state.hudSize !== display.hudSize
        state = display
        if (sizeChanged && panel?.isVisible()) layoutPanel()
        const stats = buildStats(state)
        readings = stats.map(({ label, value }) => `${label} ${value}`).join('  ')
        const tooltip = tooltipText(state, stats)
        if (tooltip !== shownTooltip) {
            shownTooltip = tooltip
            tray.setToolTip(tooltip)
        }
        if (updateMenuBar) updateMenuBar(stats)
        else refreshMenu()
        if (openCard && !state.nodes.some(({ id }) => id === openCard)) {
            releaseCard()
            pushDetails()
        }
        pushState()
    }

    function cancelPanelDestroy() {
        if (panelDestroyTimer) {
            clearTimeout(panelDestroyTimer)
            panelDestroyTimer = undefined
        }
    }

    function schedulePanelDestroy() {
        cancelPanelDestroy()
        panelDestroyTimer = setTimeout(() => {
            panelDestroyTimer = undefined
            if (panel && !panel.isDestroyed() && !panelMotion?.isOpen() && !loading) {
                panel.destroy()
            }
        }, panelIdleDestroyMs)
        panelDestroyTimer.unref?.()
    }

    function announceVisibility(visible) {
        if (!panel || panel.isDestroyed()) return
        panel.webContents.setBackgroundThrottling(!visible)
        panel.webContents.send('tray:visibility', visible)
        if (visible) cancelPanelDestroy()
        else {
            releaseCard()
            schedulePanelDestroy()
        }
        onPanelVisibility(visible)
    }

    function createPanelWindow() {
        const window = new BrowserWindow({
            ...hudDimensions[state.hudSize],
            ...(isMac && { type: 'panel' }),
            fullscreenable: false,
            maximizable: false,
            frame: false,
            show: false,
            resizable: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            backgroundColor: '#121316',
            webPreferences: {
                preload: join(__dirname, 'tray-preload.cjs'),
                sandbox: true,
                contextIsolation: true,
                backgroundThrottling: true,
            },
        })
        if (isMac) {
            window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
        }
        panelMotion = createWindowMotion(window, () => systemPreferences.getAnimationSettings().prefersReducedMotion)
        window.on('closed', () => {
            cancelPanelDestroy()
            panel = undefined
            panelMotion = undefined
            releaseCard()
        })
        window.on('show', () => announceVisibility(true))
        window.on('hide', () => announceVisibility(false))
        window.on('blur', () => {
            if (!panelMotion?.isOpen()) return
            if (!isMac) toggleGuard.markBlurHidden()
            panelMotion.hide()
        })
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        window.webContents.on('will-navigate', (event) => event.preventDefault())
        return window
    }

    async function togglePanel(options) {
        if (loading) return
        if (panelMotion?.isOpen()) return panelMotion.hide()
        cancelPanelDestroy()
        if (options.fromClick && !isMac && !toggleGuard.shouldOpen()) return
        if (!panel) {
            panel = createPanelWindow()
            loading = panel.loadURL(panelUrl)
            try {
                await loading
            } catch (error) {
                panel?.destroy()
                throw error
            } finally {
                loading = undefined
            }
            if (!panel || panel.isDestroyed()) return
        }
        panelAnchor = resolveAnchor(options)
        layoutPanel()
        panel.webContents.send('tray:state', panelState())
        panelMotion.show()
        panel.focus()
    }

    function openPanel(options = {}) {
        void togglePanel(options).catch((error) => console.error('Could not open the quick panel', error))
    }

    function closePanel() {
        panelMotion?.hide()
    }

    function probeHost() {
        return detectStatusNotifierHost({ platform, execFile: run }).then((result) => {
            hostState = result
            if (result === 'missing') {
                console.warn(
                    'No StatusNotifierItem host is running, so the NodeStats tray icon is hidden. ' +
                        'Open the quick panel from the application menu or the keyboard shortcut.',
                )
            }
            return result
        })
    }

    if (isMac) {
        tray.on('click', () => openPanel())
        tray.on('right-click', () =>
            tray.popUpContextMenu(
                Menu.buildFromTemplate(
                    buildMacContextMenuTemplate({
                        hud: hud?.state() ?? noHud,
                        snoozeAvailable: state.snoozeAvailable,
                        handlers,
                    }),
                ),
            ),
        )
    } else {
        tray.on('click', (_event, bounds) => openPanel({ clickBounds: bounds, nearCursor: true, fromClick: true }))
    }
    const staleTimer = isWindows ? setInterval(refreshIcon, staleCheckIntervalMs) : undefined
    staleTimer?.unref?.()
    const displayEvents = ['display-metrics-changed', 'display-added', 'display-removed']
    if (icons) for (const name of displayEvents) screen.on(name, refreshIcon)
    update()
    const hostProbe = platform === 'linux' ? probeHost().catch(() => undefined) : Promise.resolve()
    return {
        update,
        openPanel: () => openPanel({ nearCursor: false }),
        refreshHud,
        intent: handleIntent,
        setDetails: acceptDetails,
        openCard: () => openCard,
        resize(height) {
            if (!Number.isSafeInteger(height) || height < 1 || height === contentHeight) return
            contentHeight = height
            if (panel && !panel.isDestroyed()) layoutPanel()
        },
        isPanelOpen: () => Boolean(loading || panelMotion?.isOpen()),
        owns(event) {
            return event.sender === panel?.webContents && event.senderFrame?.url === panelUrl
        },
        action,
        closePanel,
        iconVisible: () => iconCreated && hostState !== 'missing',
        hostState: () => hostState,
        ready: () => hostProbe,
        probeHost,
        dispose() {
            clearInterval(staleTimer)
            cancelPanelDestroy()
            if (icons) for (const name of displayEvents) screen.removeListener(name, refreshIcon)
        },
    }
}

module.exports = { createTray, normalizeSnapshot, trayConnection, displayReading }
