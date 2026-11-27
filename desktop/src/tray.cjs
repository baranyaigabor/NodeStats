/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { join } = require('node:path')

const { createMenuBarImage } = require('./menu-bar-image.cjs')
const { createWindowMotion } = require('./window-motion.cjs')
const { displayReading, hudDimensions, presentPanel } = require('./workspace-panel.cjs')
const utilization = ['cpu', 'gpu', 'memory']
const extraUnits = { network: 'B/s', power: 'W', temperature: '°C', storage: '%', system: 's' }
const groups = [...utilization, ...Object.keys(extraUnits)]
const hudFontSizes = [11, 13, 16, 18]

const paths = { workspace: '/', connect: '/?connect=1', settings: '/desktop/', profile: '/profile/', login: '/login/' }
const localNodeId = 'this-machine'
const isMac = process.platform === 'darwin'

function normalizeSnapshot(raw) {
    const nodes = Array.isArray(raw?.nodes)
        ? raw.nodes.flatMap((node) => {
              if (
                  typeof node?.id !== 'string' ||
                  !/^[a-z0-9_-]{1,128}$/i.test(node.id) ||
                  typeof node.name !== 'string'
              )
                  return []
              return [
                  {
                      id: node.id,
                      name: node.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 160),
                      favorite: node.favorite === true,
                      refreshIntervalMs:
                          Number.isInteger(node.refreshIntervalMs) &&
                          node.refreshIntervalMs >= 10 &&
                          node.refreshIntervalMs <= 60_000
                              ? node.refreshIntervalMs
                              : null,
                      sampleAt: typeof node.sampleAt === 'string' ? node.sampleAt : null,
                      status: ['Live', 'Offline', 'Paired'].includes(node.status) ? node.status : 'Offline',
                      values: Object.fromEntries(
                          utilization.map((key) => {
                              const value = node.values?.[key]
                              return [key, Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null]
                          }),
                      ),
                      readings: Object.fromEntries(
                          Object.entries(extraUnits).map(([key, unit]) => {
                              const reading = node.readings?.[key]
                              return [
                                  key,
                                  reading?.unit === unit && Number.isFinite(reading.value)
                                      ? { value: reading.value, unit }
                                      : null,
                              ]
                          }),
                      ),
                  },
              ]
          })
        : []
    return {
        hudSize:
            typeof raw?.hudSize === 'string' && Object.hasOwn(hudDimensions, raw.hudSize) ? raw.hudSize : 'Standard',
        hudFontSize: hudFontSizes.includes(raw?.hudFontSize) ? raw.hudFontSize : 13,
        signedIn: raw?.signedIn === true,
        account: typeof raw?.account === 'string' ? raw.account.slice(0, 128) : null,
        alerts: raw?.alerts && {
            offline: raw.alerts.offline === true,
            overload: raw.alerts.overload === true,
            threshold: Number.isFinite(raw.alerts.threshold) ? Math.max(50, Math.min(100, raw.alerts.threshold)) : 90,
        },
        phase: ['loading', 'error'].includes(raw?.phase) ? raw.phase : 'ready',
        metrics: Array.isArray(raw?.metrics) ? [...new Set(raw.metrics.filter((group) => groups.includes(group)))] : [],
        nodes: raw?.signedIn === true ? nodes : nodes.filter(({ id }) => id === localNodeId),
    }
}

function createTray({ root, app, open }) {
    const { BrowserWindow, Menu, nativeImage, screen, systemPreferences, Tray } = require('electron')
    const generated = join(root, '.generated')
    const icon = nativeImage.createFromPath(join(generated, isMac ? 'trayTemplate.png' : 'tray.png'))
    if (isMac) icon.setTemplateImage(true)
    const tray = new Tray(icon)
    const updateMenuBar = isMac && createMenuBarImage({ nativeImage, BrowserWindow, icon, tray })
    const panelUrl = 'app://localhost/desktop-panel/index.html'
    let panel
    let panelMotion
    let loading
    let state = normalizeSnapshot()
    let contentHeight = 1
    let fingerprint

    function action(name, id) {
        if (name === 'quit') return app.quit()
        panelMotion?.hide()
        if (name === 'node' && state.nodes.some((node) => node.id === id)) {
            open('/?node=' + encodeURIComponent(id))
        } else if (Object.hasOwn(paths, name)) {
            open(paths[name])
        }
    }

    function layoutPanel() {
        const anchor = isMac ? tray.getBounds() : null
        const display = anchor
            ? screen.getDisplayMatching(anchor)
            : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
        const area = display.workArea
        const dimensions = hudDimensions[state.hudSize]
        const width = Math.min(dimensions.width, Math.max(1, area.width - 16))
        const height = Math.min(contentHeight, Math.max(1, area.height - 16))
        const centerX = anchor ? anchor.x + anchor.width / 2 : area.x + area.width / 2
        const top = anchor ? anchor.y + anchor.height + 4 : area.y + (area.height - height) / 2
        panel.setBounds({
            width,
            height,
            x: Math.round(Math.max(area.x + 8, Math.min(area.x + area.width - width - 8, centerX - width / 2))),
            y: Math.round(Math.max(area.y, Math.min(area.y + area.height - height - 8, top))),
        })
    }

    function update(next = normalizeSnapshot()) {
        // Keep timing fields and unlisted nodes out of the rendered tray.
        const display = presentPanel(next)
        const serialized = JSON.stringify(display)
        if (fingerprint === serialized) return
        fingerprint = serialized
        const sizeChanged = state.hudSize !== display.hudSize
        state = display
        if (sizeChanged && panel?.isVisible()) layoutPanel()
        const pinned = state.nodes[0]
        const stats = pinned
            ? state.metrics.map(({ id, label }) => ({
                  label,
                  value: pinned.readings[id].text,
                  percent: ['cpu', 'gpu', 'memory', 'storage'].includes(id),
              }))
            : []
        const readings = stats.map(({ label, value }) => `${label} ${value}`).join('  ')
        tray.setToolTip(readings ? `NodeStats · ${pinned.name} · ${readings}` : 'NodeStats')
        if (updateMenuBar) {
            updateMenuBar(stats)
            panel?.webContents.send('tray:state', state)
            return
        }

        const template = [
            { label: 'Open Dashboard', click: () => action('workspace') },
            { label: 'Open Quick Panel', click: openPanel },
            { type: 'separator' },
        ]
        if (pinned && readings) template.push({ label: readings, enabled: false })
        if (state.phase === 'loading') template.push({ label: 'Loading nodes…', enabled: false })
        if (state.phase === 'error') template.push({ label: 'Could not refresh nodes', enabled: false })
        if (state.phase === 'ready' && !pinned) template.push({ label: 'No connected nodes', enabled: false })
        for (const node of state.nodes.slice(0, 12)) {
            const detail = state.metrics.flatMap(({ id, label }) => {
                const { text } = node.readings[id]
                return text === '—' ? [] : [`${label} ${text}`]
            })
            template.push({
                label: [(node.favorite ? '★ ' : '') + node.name, node.status, ...detail]
                    .join('  ·  ')
                    .replaceAll('&', '&&'),
                click: () => action('node', node.id),
            })
        }
        template.push(
            { type: 'separator' },
            { label: 'Connect node', click: () => action('connect') },
            state.signedIn
                ? { label: 'Account', click: () => action('profile') }
                : { label: 'Log in', click: () => action('login') },
            { label: 'Desktop settings', click: () => action('settings') },
        )
        template.push({ type: 'separator' }, { label: 'Quit NodeStats', click: () => action('quit') })
        tray.setContextMenu(Menu.buildFromTemplate(template))
        panel?.webContents.send('tray:state', state)
    }

    async function togglePanel() {
        if (loading) return
        if (panelMotion?.isOpen()) return panelMotion.hide()
        if (!panel) {
            panel = new BrowserWindow({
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
                    backgroundThrottling: false,
                },
            })
            if (isMac) {
                panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
            }
            panelMotion = createWindowMotion(panel, () => systemPreferences.getAnimationSettings().prefersReducedMotion)
            panel.on('closed', () => {
                panel = undefined
                panelMotion = undefined
            })
            panel.on('blur', () => panelMotion?.hide())
            panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
            panel.webContents.on('will-navigate', (event) => event.preventDefault())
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
        layoutPanel()
        panel.webContents.send('tray:state', state)
        panelMotion.show()
        panel.focus()
    }

    function openPanel() {
        void togglePanel().catch((error) => console.error('Could not open the quick panel', error))
    }

    if (isMac) {
        tray.on('click', openPanel)
        tray.on('right-click', () =>
            tray.popUpContextMenu(
                Menu.buildFromTemplate([
                    { label: 'Open Dashboard', click: () => action('workspace') },
                    { label: 'Quit NodeStats', click: () => action('quit') },
                ]),
            ),
        )
    } else if (process.platform === 'win32') {
        tray.on('click', openPanel)
    }
    update()
    return {
        update,
        openPanel,
        resize(height) {
            if (!Number.isSafeInteger(height) || height < 1 || height === contentHeight) return
            contentHeight = height
            layoutPanel()
        },
        isPanelOpen: () => Boolean(loading || panelMotion?.isOpen()),
        owns(event) {
            return event.sender === panel?.webContents && event.senderFrame?.url === panelUrl
        },
        action,
        closePanel: () => panelMotion?.hide(),
    }
}

module.exports = { createTray, normalizeSnapshot, displayReading }
