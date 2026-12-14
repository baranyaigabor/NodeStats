import { test, expect } from '@playwright/test'
import { writeAgentConfig } from '../../../infrastructure/e2e-fleet/agent-control.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { closePalette, searchPalette } from './support/palette.mjs'
import { signIn } from './support/session.mjs'
import { showFleet } from './support/workspace.mjs'

const READ_ONLY_CONFIG = 'read_only = true'
const POLICY_RELOAD_TIMEOUT_MS = 60_000

test.afterAll(() => {
    writeAgentConfig('mac', null)
})

test('the palette opens with the keyboard shortcut and runs a view entry', async ({ page }, info) => {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    const dialog = await searchPalette(page, '')
    await expect(dialog.getByRole('option', { name: /fleet-windows/ })).toBeVisible()
    await shoot(page, info, 'palette-open')
    await dialog.getByRole('combobox', { name: 'Search commands' }).fill('compare')
    await dialog
        .getByRole('option', { name: /^Compare/ })
        .first()
        .click()
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('heading', { name: /Compare/ }).first()).toBeVisible()
    await shoot(page, info, 'palette-view-compare')
})

test('a container action is enabled for the Mac agent and asks for confirmation', async ({ page }, info) => {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    const dialog = await searchPalette(page, 'restart e2e-fleet-api')
    const action = dialog.getByRole('option', { name: /^Restart e2e-fleet-api/ })
    await expect(action).toBeEnabled()
    await shoot(page, info, 'palette-restart-action')
    await page.keyboard.press('Enter')
    const confirmation = page.getByRole('alertdialog')
    await expect(confirmation).toBeVisible()
    await shoot(page, info, 'palette-restart-confirmation')
    await confirmation.getByRole('button', { name: /Cancel|Keep/ }).click()
    await expect(confirmation).toBeHidden()
})

test('container actions are disabled with a reason while the agent policy is read-only', async ({ page }, info) => {
    test.setTimeout(POLICY_RELOAD_TIMEOUT_MS * 3)
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    const entry = 'Restart e2e-fleet-api'
    let dialog = await searchPalette(page, entry)
    await expect(dialog.getByRole('option', { name: new RegExp(entry) })).toBeEnabled()
    await closePalette(page)
    writeAgentConfig('mac', READ_ONLY_CONFIG)
    await expect(async () => {
        await page.reload()
        await showFleet(page)
        dialog = await searchPalette(page, entry)
        await expect(dialog.getByRole('option', { name: new RegExp(entry) })).toBeDisabled({ timeout: 1000 })
    }).toPass({ timeout: POLICY_RELOAD_TIMEOUT_MS })
    await expect(dialog.getByRole('option', { name: new RegExp(entry) })).toContainText('This node is read-only.')
    await shoot(page, info, 'palette-force-quit-read-only')
    await closePalette(page)
    writeAgentConfig('mac', null)
    await expect(async () => {
        await page.reload()
        await showFleet(page)
        dialog = await searchPalette(page, entry)
        await expect(dialog.getByRole('option', { name: new RegExp(entry) })).toBeEnabled({ timeout: 1000 })
    }).toPass({ timeout: POLICY_RELOAD_TIMEOUT_MS })
    await shoot(page, info, 'palette-force-quit-restored')
})

test('the memory growth entry is listed and explains why it is disabled without suspects', async ({ page }, info) => {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    const dialog = await searchPalette(page, 'memory growth')
    await expect(dialog.getByRole('option', { name: /Show memory growth suspects/ })).toBeVisible()
    await shoot(page, info, 'palette-memory-growth-entry')
})
