/* eslint-disable @typescript-eslint/no-require-imports -- Node test support for the Electron main process. */
const { EventEmitter } = require('node:events')

const fullHd = { x: 0, y: 0, width: 1920, height: 1080 }

/**
 * Builds a display description whose work area excludes a bottom taskbar.
 *
 * @param {{ scaleFactor?: number, taskbar?: number, bounds?: object }} [options] Scale, taskbar height and bounds.
 * @returns {object} A display fixture.
 */
function createDisplay({ scaleFactor = 1, taskbar = 40, bounds = fullHd } = {}) {
    return {
        scaleFactor,
        bounds,
        workArea: { ...bounds, height: bounds.height - taskbar },
    }
}

class FakeWebContents extends EventEmitter {
    constructor() {
        super()
        this.sent = []
        this.throttling = []
    }

    send(channel, payload) {
        this.sent.push([channel, payload])
    }

    setBackgroundThrottling(allowed) {
        this.throttling.push(allowed)
    }

    setWindowOpenHandler() {}
}

/**
 * Creates a fake Electron module that records what the tray does with it.
 *
 * @param {{ display?: object, cursor?: { x: number, y: number }, trayBounds?: object, failTray?: boolean }} [options]
 * Fixtures for the screen, the tray icon and failure injection.
 * @returns {{ electron: object, windows: object[], trays: object[], screen: object, menus: object[], images: object[] }}
 * The module and its recorders.
 */
function createFakeElectron({
    display = createDisplay(),
    cursor = { x: 960, y: 540 },
    trayBounds = { x: 0, y: 0, width: 0, height: 0 },
    failTray = false,
} = {}) {
    const windows = []
    const trays = []
    const menus = []
    const images = []

    class FakeTray extends EventEmitter {
        constructor(image) {
            super()
            if (failTray) throw new Error('No tray host')
            this.images = [image]
            this.tooltips = []
            this.menus = []
            this.popups = []
            trays.push(this)
        }

        setImage(image) {
            this.images.push(image)
        }

        setToolTip(text) {
            this.tooltips.push(text)
        }

        setContextMenu(menu) {
            this.menus.push(menu)
        }

        popUpContextMenu(menu) {
            this.popups.push(menu)
        }

        getBounds() {
            return trayBounds
        }

        isDestroyed() {
            return false
        }
    }

    class FakeBrowserWindow extends EventEmitter {
        constructor(options) {
            super()
            this.options = options
            this.webContents = new FakeWebContents()
            this.visible = false
            this.bounds = []
            this.destroyed = false
            windows.push(this)
        }

        loadURL(url) {
            this.url = url
            return Promise.resolve()
        }

        setVisibleOnAllWorkspaces() {}

        setBounds(bounds) {
            this.bounds.push(bounds)
        }

        isVisible() {
            return this.visible
        }

        isMinimized() {
            return false
        }

        restore() {}

        setOpacity() {}

        getOpacity() {
            return 1
        }

        show() {
            this.visible = true
            this.emit('show')
        }

        hide() {
            this.visible = false
            this.emit('hide')
        }

        focus() {}

        isDestroyed() {
            return this.destroyed
        }

        destroy() {
            this.destroyed = true
        }
    }

    const screen = Object.assign(new EventEmitter(), {
        display,
        cursor,
        getPrimaryDisplay: () => screen.display,
        getDisplayMatching: () => screen.display,
        getDisplayNearestPoint: () => screen.display,
        getCursorScreenPoint: () => screen.cursor,
    })

    const electron = {
        BrowserWindow: FakeBrowserWindow,
        Tray: FakeTray,
        Menu: {
            buildFromTemplate(template) {
                const menu = { template }
                menus.push(menu)
                return menu
            },
        },
        nativeImage: {
            createFromPath: (path) => ({ path, setTemplateImage() {} }),
            createFromBuffer(buffer, options) {
                const image = { buffer, options }
                images.push(image)
                return image
            },
            createEmpty: () => ({ addRepresentation() {}, setTemplateImage() {} }),
        },
        screen,
        systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: true }) },
    }
    return { electron, windows, trays, screen, menus, images }
}

module.exports = { createDisplay, createFakeElectron }
