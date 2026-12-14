import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CACHE = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), 'Library', 'Caches', 'ms-playwright')
const CHROMIUM_APP = join(
    'chrome-mac-arm64',
    'Google Chrome for Testing.app',
    'Contents',
    'MacOS',
    'Google Chrome for Testing',
)

/**
 * Finds a Chromium build to launch. Playwright 1.63 asks for revision 1243, but the cache of this Mac holds a newer
 * revision installed by another toolchain; the bed uses the newest one it finds instead of downloading a second copy.
 *
 * @returns {string | undefined} The executable path, or undefined to let Playwright use its own default.
 */
export function locateChromium() {
    if (process.env.E2E_FLEET_CHROMIUM) return process.env.E2E_FLEET_CHROMIUM
    if (!existsSync(CACHE)) return undefined
    const revisions = readdirSync(CACHE)
        .filter((entry) => /^chromium-\d+$/.test(entry))
        .sort((left, right) => Number(right.split('-')[1]) - Number(left.split('-')[1]))
    const executable = revisions.map((entry) => join(CACHE, entry, CHROMIUM_APP)).find((path) => existsSync(path))
    return executable
}
