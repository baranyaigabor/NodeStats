/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const fileSystem = require('node:fs/promises')
const { join } = require('node:path')

const { normalizeOverlaySettings } = require('./overlay-manager.cjs')

const fileName = 'overlay-preferences.json'
const maxFileBytes = 64 * 1024
const schemaVersion = 1

/**
 * Persists whether the Performance Monitor should run and how it looks, so it returns after a restart.
 *
 * Reads never throw: a missing, oversized or corrupt file yields the defaults. Writes replace the file atomically
 * and are serialized, so concurrent saves cannot interleave.
 *
 * @param {object} options Store dependencies.
 * @param {() => string} options.directory Resolves the directory that holds the file.
 * @param {string} [options.platform] Operating system whose position presets are accepted.
 * @param {Pick<typeof fileSystem, 'readFile' | 'writeFile' | 'rename' | 'mkdir'>} [options.files] File system, replaceable in tests.
 * @returns {{
 *   load(): Promise<{ stored: boolean, enabled: boolean, settings: object }>,
 *   save(preference: { enabled: boolean, settings: unknown }): Promise<void>,
 * }} The store.
 */
function createOverlayPreferences({ directory, platform = process.platform, files = fileSystem }) {
    let writes = Promise.resolve()

    const defaults = () => ({ stored: false, enabled: false, settings: normalizeOverlaySettings(undefined, platform) })

    async function load() {
        let text
        try {
            text = await files.readFile(join(directory(), fileName), 'utf8')
        } catch {
            return defaults()
        }
        if (text.length > maxFileBytes) return defaults()
        let parsed
        try {
            parsed = JSON.parse(text)
        } catch {
            return defaults()
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults()
        const rawSettings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : undefined
        const isLegacyV1App =
            (parsed.version === 1 || parsed.version === undefined) &&
            typeof rawSettings?.application === 'string' &&
            rawSettings.application.length > 0 &&
            rawSettings.metricScope === undefined
        return {
            stored: true,
            enabled: parsed.enabled === true,
            settings: normalizeOverlaySettings(
                isLegacyV1App ? { ...rawSettings, metricScope: 'app' } : rawSettings,
                platform,
            ),
        }
    }

    async function write({ enabled, settings }) {
        const path = join(directory(), fileName)
        const body = JSON.stringify({
            version: schemaVersion,
            enabled: enabled === true,
            settings: normalizeOverlaySettings(settings, platform),
        })
        await files.mkdir(directory(), { recursive: true })
        const temporary = path + '.tmp'
        await files.writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 })
        await files.rename(temporary, path)
    }

    function save(preference) {
        const result = writes.then(() => write(preference))
        writes = result.catch(() => undefined)
        return result
    }

    return { load, save }
}

module.exports = { createOverlayPreferences }
