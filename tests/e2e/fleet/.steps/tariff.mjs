export default async ({ page }) => {
    page.on('console', (m) => {
        if (m.type() === 'error') console.log('console.error', m.text().slice(0, 500))
    })
    page.on('response', (r) => {
        if (r.url().includes('/api/') && r.request().method() !== 'GET')
            console.log(r.status(), r.request().method(), r.url(), r.request().postData()?.slice(0, 300))
    })
    await page.goto('http://127.0.0.1:41800/desktop#energy')
    const form = page.getByRole('region', { name: 'Electricity price' })
    await form.getByRole('textbox', { name: 'Valid from (start of day)' }).fill('2026-12-01')
    await form.getByRole('textbox', { name: /^Price per kWh/ }).fill('0.20')
    await form.getByRole('button', { name: 'Add price period' }).click()
    await page.waitForTimeout(3000)
    console.log(
        await page
            .locator('body')
            .innerText()
            .then((t) => t.slice(0, 300)),
    )
}
