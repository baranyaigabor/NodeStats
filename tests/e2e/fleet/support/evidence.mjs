import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.E2E_FLEET_EVIDENCE ?? join(homedir(), '.cache', 'nodestats-e2e-fleet', 'evidence')

/**
 * Directory of the evidence files of one browser project.
 *
 * @param {string} project Playwright project name.
 * @returns {string} The created directory.
 */
export function evidenceDirectory(project) {
    const directory = join(ROOT, 'screenshots', project)
    mkdirSync(directory, { recursive: true })
    return directory
}

/**
 * Saves a screenshot of the page as evidence of a flow.
 *
 * @param {import('@playwright/test').Page} page Browser page.
 * @param {import('@playwright/test').TestInfo} info Test info, used for the project name.
 * @param {string} name File name without the extension.
 * @returns {Promise<void>} Resolves when the file is written.
 */
export async function shoot(page, info, name) {
    await page.screenshot({ path: join(evidenceDirectory(info.project.name), `${name}.png`) })
}
