import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.waitForTimeout(2500)
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('combobox', { name: 'Search commands' }).fill('restart e2e-fleet-api')
    await page.waitForTimeout(1500)
    writeFileSync('/tmp/palette2.aria.txt', await page.locator('[role=dialog]').ariaSnapshot())
    await page.screenshot({ path: '/tmp/palette2.png' })
    await page.getByRole('combobox', { name: 'Search commands' }).fill('kill')
    await page.waitForTimeout(1000)
    writeFileSync('/tmp/palette3.aria.txt', await page.locator('[role=dialog]').ariaSnapshot())
    await page.getByRole('combobox', { name: 'Search commands' }).fill('memory')
    await page.waitForTimeout(1000)
    writeFileSync('/tmp/palette4.aria.txt', await page.locator('[role=dialog]').ariaSnapshot())
}
