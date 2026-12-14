import { test, expect } from '@playwright/test'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'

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
