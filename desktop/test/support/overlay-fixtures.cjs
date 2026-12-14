/* eslint-disable @typescript-eslint/no-require-imports -- Node test support for the Electron main process. */
const { join } = require('node:path')
const { createOverlayController } = require('../../src/overlay-controller.cjs')
const { createOverlayPreferences } = require('../../src/overlay-preferences.cjs')

const directory = '/user-data'
const preferencePath = join(directory, 'overlay-preferences.json')

/**
 * Builds an in memory file system that supports the operations of the preference store.
 *
 * @param {Record<string, string>} [initial] Files that exist at the start, by path.
 * @returns {object} The file operations plus `store` and `writes` for inspection.
 */
function memoryFiles(initial = {}) {
    const store = new Map(Object.entries(initial))
    const writes = []
    return {
        store,
        writes,
        readFile: async (path) => {
            if (!store.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return store.get(path)
        },
        writeFile: async (path, body) => {
            writes.push(path)
            store.set(path, body)
        },
        rename: async (from, to) => {
            store.set(to, store.get(from))
            store.delete(from)
        },
        mkdir: async () => undefined,
    }
}

/**
 * Builds a helper process manager that records every call and can be told whether the session supports the helper.
 *
 * @param {{ supported?: boolean }} [options] Whether launching succeeds.
 * @returns {object} The manager with a `calls` log.
 */
function fakeManager({ supported = true } = {}) {
    let running = false
    const calls = []
    const status = () => ({ running, supported })
    return {
        calls,
        status,
        launch(settings) {
            calls.push(['launch', settings])
            running = supported
            return status()
        },
        async stop() {
            calls.push(['stop'])
            running = false
            return status()
        },
        configure: (settings) => calls.push(['configure', settings]),
        close() {
            running = false
        },
    }
}

/**
 * Starts one run of the application: a controller on the shared preference files, as `main.cjs` creates it.
 *
 * @param {{ platform?: string, files?: object, supported?: boolean, onChange?: () => void }} [options] Run settings.
 * @returns {{ manager: object, controller: object, files: object, errors: string[] }} The run.
 */
function startRun({ platform = 'win32', files = memoryFiles(), supported = true, onChange = () => undefined } = {}) {
    const manager = fakeManager({ supported })
    const preferences = createOverlayPreferences({ directory: () => directory, platform, files })
    const errors = []
    const controller = createOverlayController({
        manager,
        preferences,
        platform,
        isSupported: () => supported,
        onChange,
        log: (message) => errors.push(message),
    })
    return { manager, controller, files, errors }
}

const savedPreference = (files) => JSON.parse(files.store.get(preferencePath))

module.exports = { directory, fakeManager, memoryFiles, preferencePath, savedPreference, startRun }
