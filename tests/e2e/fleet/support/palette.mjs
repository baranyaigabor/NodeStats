import { expect } from '@playwright/test'

/**
 * Opens the command palette with the keyboard shortcut and types a query.
 *
 * @param {import('@playwright/test').Page} page Browser page on the workspace.
 * @param {string} query Text to search for.
 * @returns {Promise<import('@playwright/test').Locator>} The palette dialog.
 */
export async function searchPalette(page, query) {
    const dialog = page.getByRole('dialog', { name: 'Command palette' })
    await expect(async () => {
        if (!(await dialog.isVisible())) await page.keyboard.press('ControlOrMeta+k')
        await expect(dialog).toBeVisible({ timeout: 1500 })
    }).toPass()
    const search = dialog.getByRole('combobox', { name: 'Search commands' })
    await search.fill(query)
    return dialog
}

/**
 * Closes the command palette with the keyboard.
 *
 * @param {import('@playwright/test').Page} page Browser page.
 * @returns {Promise<void>} Resolves once the palette is gone.
 */
export async function closePalette(page) {
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeHidden()
}
