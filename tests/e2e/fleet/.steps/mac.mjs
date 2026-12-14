import { writeFileSync } from 'node:fs'
export default async ({ page }) => {
    await page.getByRole('button', { name: 'fleet-mac Online' }).click()
    await page.waitForTimeout(4000)
    await page.getByRole('region', { name: 'Energy cost' }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: '/tmp/s-mac.png' })
    writeFileSync('/tmp/s-mac-energy.yml', await page.getByRole('region', { name: 'Energy cost' }).ariaSnapshot())
}
