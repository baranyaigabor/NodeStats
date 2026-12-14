import { expect } from '@playwright/test'
import { join } from 'node:path'
import { evidenceDirectory } from './evidence.mjs'

/**
 * Locates the frame of a registered host panel by its title.
 *
 * @param {import('@playwright/test').Page} page Browser page on a node.
 * @param {string} title Title of the panel.
 * @returns {import('@playwright/test').Locator} The frame, whether or not it is on the page.
 */
export function panelFrame(page, title) {
    return page.locator(`section.section-panel[aria-label="${title}"]`)
}

/**
 * Opens one of the dedicated views of the host navigation (`Listening ports`, `Audit events`, `Service map`,
 * `Drift log`) and returns its frame.
 *
 * @param {import('@playwright/test').Page} page Browser page on a node.
 * @param {string} title Title of the view.
 * @returns {Promise<import('@playwright/test').Locator>} The frame of the view.
 */
export async function openView(page, title) {
    const tab = page.getByRole('button', { name: title, exact: true })
    await expect(tab).toBeVisible()
    await tab.click()
    await expect(tab).toHaveAttribute('aria-pressed', 'true')
    const frame = panelFrame(page, title)
    await expect(frame).toBeVisible()
    return frame
}

/**
 * Returns to the overview of the host navigation.
 *
 * @param {import('@playwright/test').Page} page Browser page on a node.
 * @returns {Promise<void>} Resolves when the overview is selected.
 */
export async function openOverview(page) {
    const tab = page.getByRole('button', { name: 'overview', exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-pressed', 'true')
}

const TALL_PANEL_MARGIN_PX = 200
const HIDE_STICKY_CHROME = 'header, aside { visibility: hidden !important }'

/**
 * Saves a screenshot of one panel frame as evidence. A panel taller than the window is captured whole by growing
 * the window for the shot, and the sticky header and sidebar are hidden so they do not cover the panel.
 *
 * @param {import('@playwright/test').Locator} frame The panel frame.
 * @param {import('@playwright/test').TestInfo} info Test info, used for the project name.
 * @param {string} name File name without the extension.
 * @returns {Promise<void>} Resolves when the file is written.
 */
export async function shootPanel(frame, info, name) {
    const page = frame.page()
    const original = page.viewportSize()
    await frame.scrollIntoViewIfNeeded()
    const box = await frame.boundingBox()
    const grown = box && original && box.height + TALL_PANEL_MARGIN_PX > original.height
    if (grown)
        await page.setViewportSize({ width: original.width, height: Math.ceil(box.height) + TALL_PANEL_MARGIN_PX })
    try {
        await frame.scrollIntoViewIfNeeded()
        await frame.screenshot({
            path: join(evidenceDirectory(info.project.name), `${name}.png`),
            style: HIDE_STICKY_CHROME,
        })
    } finally {
        if (grown) await page.setViewportSize(original)
    }
}

/**
 * Turns a panel title into a file name part.
 *
 * @param {string} title Title of the panel.
 * @returns {string} Lower case words joined by dashes.
 */
export function slug(title) {
    return title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
}
