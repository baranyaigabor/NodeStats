import { test, expect } from '@playwright/test'
import { api } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { searchPalette } from './support/palette.mjs'
import { signIn } from './support/session.mjs'
import { showFleet } from './support/workspace.mjs'

const DETECTION_TIMEOUT_MS = 45 * 60_000
const LEAKING_WORKLOAD = /e2efleet \/ leak/

const RULE = [
    ['Regression window', '1'],
    ['Minimum growth', '50'],
    ['Minimum fit quality (R²)', '85'],
    ['Minimum samples in the window', '10'],
    ['Minimum window coverage', '50'],
    ['Growth must persist for', '0'],
]

async function ruleRegion(page) {
    await page.goto(`${ORIGINS.local}/desktop`)
    const region = page.getByRole('region', { name: 'Sustained memory growth' })
    await expect(region).toBeVisible()
    return region
}

test('the sustained memory growth rule is enabled with a short window and survives a reload', async ({
    page,
}, info) => {
    await signIn(page, ORIGINS.local)
    let region = await ruleRegion(page)
    const toggle = region.getByRole('checkbox', { name: 'Alert on sustained memory growth' })
    await expect(async () => {
        if (!(await toggle.isChecked()))
            await region.getByRole('button', { name: 'Enable the Sustained memory growth template' }).click()
        await expect(toggle).toBeChecked({ timeout: 2000 })
    }).toPass()
    for (const [label, value] of RULE) {
        const field = region.getByRole('spinbutton', { name: label })
        await field.fill(value)
        await field.blur()
    }
    await shoot(page, info, 'memory-growth-rule')
    await page.reload()
    region = page.getByRole('region', { name: 'Sustained memory growth' })
    await expect(region.getByRole('checkbox', { name: 'Alert on sustained memory growth' })).toBeChecked()
    for (const [label, value] of RULE) {
        await expect(region.getByRole('spinbutton', { name: label })).toHaveValue(value)
    }
})

test('the leaking test container is flagged in the palette and on its workload page', async ({ page }, info) => {
    test.setTimeout(DETECTION_TIMEOUT_MS + 120_000)
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    await expect(async () => {
        const { body } = await api(page, '/monitor/anomaly/suspects')
        expect(body.suspects.some((suspect) => LEAKING_WORKLOAD.test(suspect.subject.name))).toBe(true)
    }).toPass({ timeout: DETECTION_TIMEOUT_MS, intervals: [30_000] })
    await page.reload()
    await showFleet(page)
    let dialog
    await expect(async () => {
        dialog = await searchPalette(page, 'memory growth')
        await expect(dialog.getByRole('option', { name: /Show memory growth suspects/ })).toBeEnabled({ timeout: 2000 })
    }).toPass()
    await shoot(page, info, 'memory-growth-palette-suspects')
    await dialog.getByRole('option', { name: /e2efleet \/ leak memory growth/ }).click()
    const chip = page.getByRole('button', { name: /Possible memory growth/ })
    await expect(chip).toBeVisible()
    await chip.hover()
    await expect(page.getByRole('tooltip')).toContainText('Linear fit of the memory in use')
    await shoot(page, info, 'memory-growth-chip')
})
