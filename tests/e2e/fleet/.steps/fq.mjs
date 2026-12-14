import { searchPalette } from '../support/palette.mjs'
export default async ({ page }) => {
    const result = await searchPalette(page, 'Force quit a process on fleet-mac')
    console.log('palette helper returned', typeof result)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(3000)
    console.log('URL', page.url())
    console.log((await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 500))
    await page.screenshot({ path: '/tmp/fq.png' })
}
