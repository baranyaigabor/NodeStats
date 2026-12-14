import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.waitForTimeout(2500)
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('combobox', { name: 'Search commands' }).fill('force quit')
    await page.waitForTimeout(1000)
    console.log(await page.locator('[role=dialog]').ariaSnapshot())
    await page.getByRole('combobox', { name: 'Search commands' }).fill('task manager')
    await page.waitForTimeout(1000)
    console.log(await page.locator('[role=dialog]').ariaSnapshot())
}
