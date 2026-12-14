import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    await page.waitForTimeout(3000)
    writeFileSync('/tmp/desktop.aria.txt', await page.locator('body').ariaSnapshot())
    await page.screenshot({ path: '/tmp/desktop.png', fullPage: true })
}
