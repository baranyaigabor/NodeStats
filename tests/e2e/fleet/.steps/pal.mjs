import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.waitForTimeout(2500)
    await page.keyboard.press('ControlOrMeta+k')
    await page.waitForTimeout(1500)
    writeFileSync('/tmp/palette.aria.txt', await page.locator('body').ariaSnapshot())
    await page.screenshot({ path: '/tmp/palette.png' })
}
