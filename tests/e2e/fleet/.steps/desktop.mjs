import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    await page.waitForTimeout(3000)
    await page.screenshot({ path: '/tmp/s-desktop.png', fullPage: true })
    writeFileSync('/tmp/s-desktop.yml', await page.locator('main').ariaSnapshot())
}
