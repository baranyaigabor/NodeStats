export default async ({ page }) => {
    page.on('response', (r) => {
        if (r.url().includes('/api/') && r.request().method() !== 'GET')
            console.log(r.request().method(), r.url().replace('http://127.0.0.1:41800', ''), r.status())
    })
    await page.goto('http://127.0.0.1:41800/desktop')
    const server = page.getByRole('checkbox', { name: 'Evaluate host and Prometheus alerts on the NodeStats server' })
    await server.click()
    await page.waitForTimeout(2500)
    console.log('server', await server.isChecked())
    const region = page.getByRole('region', { name: 'Alert evaluation' })
    console.log(await region.innerText())
}
