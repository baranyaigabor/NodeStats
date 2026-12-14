export default async ({ page }) => {
    for (const name of ['fleet-debian', 'fleet-mac', 'fleet-windows', 'fleet-ubuntu']) {
        await page.getByRole('button', { name: `${name} Online` }).click()
        await page.waitForTimeout(3000)
        const region = page.getByRole('region', { name: 'Core load map' })
        await region.scrollIntoViewIfNeeded()
        await page.waitForTimeout(3000)
        console.log(
            name,
            'history sections',
            await region.locator('section').evaluateAll((e) => e.map((x) => x.getAttribute('aria-label'))),
        )
        console.log(
            name,
            'img',
            await region.getByRole('img').evaluateAll((e) => e.map((x) => x.getAttribute('aria-label')?.slice(0, 200))),
        )
        console.log(name, 'status', await region.getByRole('status').allInnerTexts())
        await region.screenshot({ path: `/tmp/heat-${name}-history.png` })
        await region.getByRole('button', { name: 'Live' }).click()
        await page.waitForTimeout(2500)
        console.log(
            name,
            'live cells',
            await region.getByRole('button', { name: /^Core \d+/ }).count(),
            await region.locator('section').evaluateAll((e) => e.map((x) => x.getAttribute('aria-label'))),
        )
        await region.screenshot({ path: `/tmp/heat-${name}-live.png` })
        await region.getByRole('button', { name: 'History' }).click()
    }
}
