export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/compare')
    for (const name of ['fleet-mac', 'fleet-windows']) {
        const c = page.getByRole('checkbox', { name: new RegExp(`^${name}`) })
        for (let i = 0; i < 5; i += 1) {
            await c.click()
            if (await c.isChecked()) break
            await page.waitForTimeout(700)
        }
    }
    await page.getByRole('button', { name: 'Export snapshot' }).click()
    const d = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download snapshot' }).click()
    await (await d).saveAs('/tmp/snapx/snap.zip')
}
