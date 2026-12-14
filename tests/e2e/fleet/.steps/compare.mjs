import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/compare')
    await page.waitForTimeout(4000)
    await page.screenshot({ path: '/tmp/s-compare.png' })
    writeFileSync('/tmp/s-compare.yml', await page.locator('main').ariaSnapshot())
}
