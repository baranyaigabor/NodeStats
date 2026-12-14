const menuId = 'nodestats-menu'
const toggleId = 'nodestats-hud-toggle'
const positionMenuId = 'nodestats-hud-positions'
const positionId = (value) => `nodestats-hud-position-${value}`

/**
 * Builds the "NodeStats" application menu entry that keeps the quick panel and the Performance Monitor reachable
 * when the system tray icon is hidden or unsupported.
 *
 * @param {object} options Menu inputs.
 * @param {{ supported: boolean, running: boolean, position: string, positions: { value: string, label: string }[] }} options.hud Monitor state.
 * @param {{ onOpenPanel(): void, onToggleHud(): void, onSelectHudPosition(position: string): void }} options.handlers Menu actions.
 * @returns {object} A menu item template with a submenu.
 */
function buildApplicationMenuTemplate({ hud, handlers }) {
    return {
        id: menuId,
        label: 'NodeStats',
        submenu: [
            { label: 'Open Quick Panel', click: handlers.onOpenPanel },
            { type: 'separator' },
            {
                id: toggleId,
                type: 'checkbox',
                label: 'Performance Monitor',
                checked: hud.running,
                enabled: hud.supported,
                click: handlers.onToggleHud,
            },
            {
                id: positionMenuId,
                label: 'Performance Monitor position',
                enabled: hud.supported,
                submenu: hud.positions.map(({ value, label }) => ({
                    id: positionId(value),
                    type: 'radio',
                    label,
                    checked: value === hud.position,
                    click: () => handlers.onSelectHudPosition(value),
                })),
            },
        ],
    }
}

/**
 * Adds the NodeStats entry to the Windows and Linux application menu. macOS keeps its native menu bar untouched.
 *
 * @param {object} options Installation inputs.
 * @param {typeof import('electron').Menu} options.Menu Electron `Menu`.
 * @param {typeof import('electron').MenuItem} options.MenuItem Electron `MenuItem`.
 * @param {string} options.platform Operating system.
 * @param {{ state(): object, toggle(): Promise<unknown>, setPosition(position: string): Promise<unknown> } | undefined} options.hud Monitor controls.
 * @param {() => void} options.openPanel Opens the quick panel.
 * @param {(message: string, error: unknown) => void} [options.log] Failure sink.
 * @returns {{ refresh(): void }} Handle that syncs the checkmarks with the monitor state.
 */
function installApplicationMenu({ Menu, MenuItem, platform, hud, openPanel, log = console.error }) {
    if (platform === 'darwin') return { refresh() {} }
    const idle = { supported: false, running: false, position: '', positions: [] }
    const fail = (message) => (error) => log(message, error)
    const handlers = {
        onOpenPanel: openPanel,
        onToggleHud: () => void hud?.toggle().catch(fail('Could not toggle the Performance Monitor')),
        onSelectHudPosition: (position) =>
            void hud?.setPosition(position).catch(fail('Could not move the Performance Monitor')),
    }
    const menu = Menu.getApplicationMenu() ?? Menu.buildFromTemplate([])
    menu.append(new MenuItem(buildApplicationMenuTemplate({ hud: hud?.state() ?? idle, handlers })))
    Menu.setApplicationMenu(menu)

    return {
        refresh() {
            const state = hud?.state() ?? idle
            const toggle = menu.getMenuItemById(toggleId)
            if (toggle) {
                toggle.checked = state.running
                toggle.enabled = state.supported
            }
            const positions = menu.getMenuItemById(positionMenuId)
            if (positions) positions.enabled = state.supported
            for (const { value } of state.positions) {
                const item = menu.getMenuItemById(positionId(value))
                if (item) item.checked = value === state.position
            }
        },
    }
}

module.exports = { buildApplicationMenuTemplate, installApplicationMenu }
