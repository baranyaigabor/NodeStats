import { expect } from '@playwright/test'
import { api } from './api.mjs'

const CAPABILITY_TIMEOUT_MS = 120_000
const SETTLE_TIMEOUT_MS = 17 * 60_000

/**
 * Opens the manage dialog of a node from its action menu and returns the agent update section of the dialog.
 *
 * @param {import('@playwright/test').Page} page Browser page on the workspace.
 * @param {string} name Node name such as `fleet-ubuntu`.
 * @returns {Promise<import('@playwright/test').Locator>} The (possibly absent) agent update region.
 */
export async function openManageDialog(page, name) {
    await page.getByRole('button', { name: `Actions for ${name}` }).click()
    await page.getByRole('menuitem', { name: 'Manage node' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    return page.getByRole('region', { name: 'Agent update' })
}

/**
 * Waits until the server knows that the agent of a node is connected and allowed to update itself.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} nodeId Node id.
 * @returns {Promise<void>} Resolves once the update capability is current.
 */
export async function waitForUpdateCapability(page, nodeId) {
    await expect(async () => {
        const { body } = await api(page, `/monitor/nodes/${nodeId}/control`)
        expect(body.connected).toBe(true)
        expect(body.capabilities.effective.updater).toBe(true)
    }).toPass({ timeout: CAPABILITY_TIMEOUT_MS })
}

/**
 * Reads the latest update job the server shows for a node.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} nodeId Node id.
 * @returns {Promise<{ commandId: string, outcome: string } | null>} The job, or null when no update was ever asked for.
 */
export async function latestUpdateJob(page, nodeId) {
    const { body } = await api(page, `/monitor/nodes/${nodeId}/update`)
    return body.job
}

/**
 * Waits until no update of a node is running, so an earlier update that never got a result from its agent
 * (the server settles it at its deadline) cannot lock the form of the next one.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} nodeId Node id.
 * @returns {Promise<void>} Resolves once the latest update is settled or absent.
 */
export async function waitForNoRunningUpdate(page, nodeId) {
    await expect
        .poll(async () => (await latestUpdateJob(page, nodeId))?.outcome ?? 'none', { timeout: SETTLE_TIMEOUT_MS })
        .not.toBe('pending')
}

/**
 * Reads the version the agent of a node reported last.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} nodeId Node id.
 * @returns {Promise<string>} The agent version.
 */
export async function reportedVersion(page, nodeId) {
    const { body } = await api(page, `/monitor/nodes/${nodeId}/control`)
    return body.capabilities.agentVersion
}

/**
 * Asks for an update through the section of the manage dialog and confirms it.
 *
 * @param {import('@playwright/test').Locator} panel The agent update region.
 * @param {string} version Version to request.
 * @returns {Promise<void>} Resolves once the request was confirmed.
 */
export async function requestUpdate(panel, version) {
    await panel.getByLabel('Version').fill(version)
    await panel.getByRole('button', { name: 'Update agent' }).click()
    await panel.getByRole('button', { name: 'Confirm update' }).click()
}
