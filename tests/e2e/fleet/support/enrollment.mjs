import { expect } from '@playwright/test'

const TOKEN_PATTERN = /nsenr_[A-Za-z0-9_-]{43}/
const SERVER_PATTERN = /--server[= ]'([^']+)'/

/** Install tab label and enrollment slot of the downloads page for every fleet platform. */
export const INSTALL_TABS = {
    macos: { label: 'macOS', slot: 'homebrew' },
    linux: { label: 'Debian / Ubuntu', slot: 'apt' },
    windows: { label: 'Windows', slot: 'windows' },
}

function enrollmentPanel(page, tab) {
    return page.locator('section.dl-enroll', { has: page.locator(`#enroll-label-${INSTALL_TABS[tab].slot}`) })
}

/**
 * Revokes the install command that the panel of an install tab currently shows.
 *
 * @param {import('@playwright/test').Page} page Browser page on the downloads page.
 * @param {keyof typeof INSTALL_TABS} tab Install tab whose command is revoked.
 * @returns {Promise<void>} Resolves once the command is gone from the panel.
 */
export async function revokeInstallCommand(page, tab) {
    const panel = enrollmentPanel(page, tab)
    const command = panel.locator('.dl-terminal-body code')
    const generated = panel.locator('.dl-terminal')
    await expect(async () => {
        if ((await command.count()) > 0) await generated.getByRole('button', { name: 'Revoke' }).click()
        await expect(command).toHaveCount(0, { timeout: 2000 })
    }).toPass()
}

/**
 * Generates a one-time install command through the downloads page and returns what the page rendered.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} origin Dashboard origin to open the downloads page on.
 * @param {{ tab: keyof typeof INSTALL_TABS, label: string }} request Install tab and label of the command.
 * @returns {Promise<{ token: string, server: string, name: string, lines: string[] }>} The parsed command.
 */
export async function generateInstallCommand(page, origin, { tab, label }) {
    await page.goto(`${origin}/downloads`)
    const { label: tabLabel } = INSTALL_TABS[tab]
    await page.getByRole('tab', { name: new RegExp(`^${tabLabel}`) }).click()
    const panel = enrollmentPanel(page, tab)
    await panel.getByLabel('Label').fill(label)
    await panel.getByRole('button', { name: 'Generate install command' }).click()
    const codes = panel.locator('.dl-terminal-body code')
    await expect(codes.first()).toBeVisible()
    const lines = await codes.allTextContents()
    const text = lines.join('\n')
    const token = TOKEN_PATTERN.exec(text)?.[0]
    const server = SERVER_PATTERN.exec(text)?.[1]
    if (!token || !server) throw new Error(`The install command has an unexpected shape: ${text}`)
    return { token, server, name: label, lines }
}
