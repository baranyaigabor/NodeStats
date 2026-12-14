import { test, expect } from '@playwright/test'
import { api } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'

const SETTINGS_PATH = '/monitor/alerts/settings'
const FOREIGN_THRESHOLD = 77
const SETTLE_MS = 6000
const VIEWPORT = { width: 1440, height: 900 }

test.describe.configure({ mode: 'serial' })

let context
let page
let original
let originalEvaluation

/**
 * Reads the alert settings of the account.
 *
 * @returns {Promise<{ revision: number, preferences: Record<string, boolean | number | string> }>} The settings.
 */
async function readSettings() {
    return (await api(page, SETTINGS_PATH)).body
}

/**
 * Saves a change on top of the current revision, like a second device of the same account would.
 *
 * @param {{ preferences?: Record<string, boolean | number | string>, serverEvaluation?: boolean }} change Change.
 * @returns {Promise<void>} Resolves once the server accepted the change.
 */
async function saveSettings(change) {
    const { revision } = await readSettings()
    const saved = await api(page, SETTINGS_PATH, { method: 'PUT', data: { ...change, revision } })
    expect(saved.status).toBe(200)
}

test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ viewport: VIEWPORT })
    page = await context.newPage()
    await signIn(page, ORIGINS.local)
    const settings = await readSettings()
    original = settings.preferences
    originalEvaluation = settings.serverEvaluation
})

test.afterAll(async () => {
    const { threshold, recovery, cpu } = original
    await saveSettings({ preferences: { threshold, recovery, cpu }, serverEvaluation: originalEvaluation })
    await context.close()
})

test('a browser that never touched the alert preferences does not overwrite what another device saved', async ({
    browser,
}, info) => {
    await saveSettings({
        preferences: { threshold: FOREIGN_THRESHOLD, recovery: !original.recovery },
        serverEvaluation: true,
    })
    const fresh = await browser.newContext({ viewport: VIEWPORT })
    const other = await fresh.newPage()
    const uploads = []
    other.on('request', (request) => {
        if (request.method() === 'PUT' && request.url().includes('/alerts/settings')) uploads.push(request.postData())
    })
    await signIn(other, ORIGINS.local)
    const loaded = other.waitForResponse(
        (response) => response.url().includes('/alerts/settings') && response.request().method() === 'GET',
    )
    await other.goto(`${ORIGINS.local}/desktop`)
    await loaded
    await other.waitForTimeout(SETTLE_MS)
    await shoot(other, info, 'alert-settings-fresh-browser')
    await fresh.close()
    expect(uploads).toEqual([])
    const kept = (await readSettings()).preferences
    expect(kept.threshold).toBe(FOREIGN_THRESHOLD)
    expect(kept.recovery).toBe(!original.recovery)
})

test('two preferences switched one right after the other are both saved', async ({
    browserName: _browserName,
}, info) => {
    await saveSettings({ serverEvaluation: true })
    const loaded = page.waitForResponse(
        (response) => response.url().includes('/alerts/settings') && response.request().method() === 'GET',
    )
    await page.goto(`${ORIGINS.local}/desktop`)
    await loaded
    const recovery = page.getByRole('checkbox', { name: 'Notify on recovery' })
    const cpu = page.getByRole('checkbox', { name: 'CPU usage' })
    await expect(recovery).toBeVisible()
    const shown = [await recovery.isChecked(), await cpu.isChecked()]
    await recovery.click()
    await cpu.click()
    await expect
        .poll(async () => {
            const { preferences } = await readSettings()
            return [preferences.recovery, preferences.cpu]
        })
        .toEqual(shown.map((value) => !value))
    await shoot(page, info, 'alert-settings-two-quick-switches')
})
