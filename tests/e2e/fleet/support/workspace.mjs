import { expect } from '@playwright/test'
import { ORIGINS } from './bed.mjs'
import { signIn } from './session.mjs'

/**
 * Signs in on the local origin and opens the workspace with the fleet loaded.
 *
 * @param {import('@playwright/test').Page} page Browser page.
 * @returns {Promise<void>} Resolves once the four fleet nodes are listed.
 */
export async function openWorkspace(page) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
}

/**
 * Waits until the fleet nodes of an already signed-in workspace are listed.
 *
 * @param {import('@playwright/test').Page} page Browser page on the workspace.
 * @returns {Promise<void>} Resolves once the fleet nodes are listed.
 */
export async function showFleet(page) {
    await expect(page.getByRole('button', { name: 'fleet-mac Online' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'fleet-windows Online' })).toBeVisible()
}

/**
 * Returns to the workspace of an already signed-in session from the landing page and waits for the fleet.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} origin Dashboard origin of the session.
 * @returns {Promise<void>} Resolves once the fleet nodes are listed.
 */
export async function returnToWorkspace(page, origin) {
    await page.goto(origin)
    await page.getByRole('link', { name: 'Workspace' }).first().click()
    await showFleet(page)
}

/**
 * Opens a fleet node in the workspace by its name.
 *
 * @param {import('@playwright/test').Page} page Browser page on the workspace.
 * @param {string} name Node name such as `fleet-debian`.
 * @returns {Promise<void>} Resolves when the node heading is shown.
 */
export async function openNode(page, name) {
    await page.getByRole('button', { name: `${name} Online` }).click()
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
}
