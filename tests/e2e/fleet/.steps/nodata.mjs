export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    const details = page.getByText('When data is missing')
    await details.click()
    const region = page.getByRole('region', { name: 'Alert rules' })
    const selects = region.getByRole('combobox')
    const count = await selects.count()
    for (let i = 0; i < count; i += 1) {
        const select = selects.nth(i)
        console.log(
            await select.getAttribute('aria-label'),
            await select.getAttribute('id'),
            await select.locator('option').allInnerTexts(),
            await select.locator('option').evaluateAll((o) => o.map((x) => x.value)),
        )
    }
    console.log(
        await region
            .getByText('Offline')
            .first()
            .evaluate((n) => n.outerHTML.slice(0, 300)),
    )
}
