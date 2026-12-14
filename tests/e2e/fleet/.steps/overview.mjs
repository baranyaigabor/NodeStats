import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.getByRole('button', { name: 'fleet-debian Online' }).click()
    await page.waitForTimeout(3000)
    await page.screenshot({ path: '/tmp/s-debian.png', fullPage: false })
    writeFileSync('/tmp/s-debian.yml', await page.locator('main').ariaSnapshot())
}
