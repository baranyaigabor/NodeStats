/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const {
    defaultOverlaySettings,
    normalizeOverlaySettings,
    overlayPositionLabels,
    overlayPositionsFor,
} = require('./overlay-manager.cjs')

/**
 * Owns the Performance Monitor preference and applies it to the helper process.
 *
 * Every mutation is serialized, persisted and then announced, so the tray menu, the application menu and the settings
 * dialog always describe the same state. Quitting the application does not clear the stored `enabled` flag, which is
 * what brings the monitor back on the next launch.
 *
 * @param {object} options Controller dependencies.
 * @param {ReturnType<typeof import('./overlay-manager.cjs').createOverlayManager>} options.manager Helper process manager.
 * @param {{ load(): Promise<{ stored: boolean, enabled: boolean, settings: object }>, save(preference: object): Promise<void> }} options.preferences Persistent store.
 * @param {string} [options.platform] Operating system whose position presets are offered.
 * @param {() => boolean} [options.isSupported] Whether the helper can run in this session.
 * @param {() => Promise<void>} [options.prepare] Capability probing that must finish before `isSupported` is trusted.
 * @param {() => void} [options.onChange] Called after the observable state changed.
 * @param {(message: string, error: unknown) => void} [options.log] Failure sink.
 * @returns {object} The controller.
 */
function createOverlayController({
    manager,
    preferences,
    platform = process.platform,
    isSupported = () => manager.status().supported,
    prepare = async () => undefined,
    onChange = () => undefined,
    log = console.error,
}) {
    const positions = overlayPositionsFor(platform).map((value) => ({ value, label: overlayPositionLabels[value] }))
    let current = { enabled: false, settings: normalizeOverlaySettings(undefined, platform) }
    let stored = false
    let loading
    let queue = Promise.resolve()

    function loaded() {
        loading ??= preferences.load().then((preference) => {
            current = { enabled: preference.enabled, settings: preference.settings }
            stored = preference.stored
        })
        return loading
    }

    function enqueue(task) {
        const result = queue.then(async () => {
            await loaded()
            return task()
        })
        queue = result.catch(() => undefined)
        return result
    }

    async function commit(next) {
        current = next
        stored = true
        try {
            await preferences.save(current)
        } catch (error) {
            log('Could not save the Performance Monitor preference', error)
        }
        onChange()
    }

    async function start(settings) {
        const next = normalizeOverlaySettings(settings, platform)
        const status = manager.launch(next)
        await commit({ enabled: status.running, settings: next })
        return status
    }

    async function halt() {
        const status = await manager.stop()
        await commit({ ...current, enabled: false })
        return status
    }

    async function apply(settings) {
        const next = normalizeOverlaySettings(settings, platform)
        manager.configure(next)
        await commit({ ...current, settings: next })
    }

    function withMetrics(settings) {
        return settings.metrics.length > 0 ? settings : { ...settings, metrics: [...defaultOverlaySettings.metrics] }
    }

    return {
        positions,

        /**
         * Describes the monitor for menus.
         *
         * @returns {{ supported: boolean, running: boolean, position: string, positions: { value: string, label: string }[] }}
         */
        state: () => ({
            supported: isSupported(),
            running: manager.status().running,
            position: current.settings.position,
            positions,
        }),

        /**
         * Describes the stored preference for the settings dialog.
         *
         * @returns {{ position: string, configured: boolean }}
         */
        describe: () => ({ position: current.settings.position, configured: stored }),

        settings: () => ({ ...current.settings, metrics: [...current.settings.metrics] }),

        /**
         * Starts the monitor again when it was running before the application last quit.
         *
         * @returns {Promise<boolean>} Whether the monitor was launched.
         */
        restore: () =>
            enqueue(async () => {
                if (!current.enabled) return false
                await prepare()
                if (!isSupported()) return false
                const status = manager.launch(current.settings)
                onChange()
                return status.running
            }),

        /**
         * Starts the monitor with explicit settings and remembers that it should keep running.
         *
         * @param {unknown} settings Settings chosen in the dialog.
         * @returns {Promise<{ running: boolean, supported: boolean, error?: string }>} The helper status.
         */
        launch: (settings) => enqueue(() => start(settings)),

        /**
         * Stops the monitor and remembers that it should stay off.
         *
         * @returns {Promise<{ running: boolean, supported: boolean, error?: string }>} The helper status.
         */
        stop: () => enqueue(halt),

        /**
         * Stores new settings and applies them to a running monitor.
         *
         * @param {unknown} settings Settings chosen in the dialog.
         * @returns {Promise<void>}
         */
        configure: (settings) => enqueue(() => apply(settings)),

        /**
         * Turns the monitor on with the stored settings, or off when it is running.
         *
         * @returns {Promise<{ running: boolean, supported: boolean, error?: string }>} The helper status.
         */
        toggle: () =>
            enqueue(async () => {
                if (manager.status().running) return halt()
                await prepare()
                if (!isSupported()) return manager.status()
                return start(withMetrics(current.settings))
            }),

        /**
         * Moves the monitor to one of the offered presets.
         *
         * @param {string} position A value from `positions`.
         * @returns {Promise<void>}
         */
        setPosition: (position) =>
            enqueue(() => {
                if (!positions.some((entry) => entry.value === position)) {
                    throw new TypeError('Unsupported Performance Monitor position')
                }
                return apply({ ...current.settings, position })
            }),
    }
}

module.exports = { createOverlayController }
