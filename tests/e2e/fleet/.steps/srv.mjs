export default async ({ page }) => {
    page.on('response', async (r) => {
        if (r.url().includes('/alerts/settings'))
            console.log(r.request().method(), r.status(), r.request().postData(), (await r.text()).slice(0, 400))
    })
    await page.goto('http://127.0.0.1:41800/desktop')
    const server = page.getByRole('checkbox', { name: 'Evaluate host and Prometheus alerts on the NodeStats server' })
    console.log('initial', await server.isChecked())
    await server.click()
    await page.waitForTimeout(3000)
    console.log('after', await server.isChecked())
    await page.reload()
    await page.waitForTimeout(2000)
    console.log(
        'after reload',
        await page
            .getByRole('checkbox', { name: 'Evaluate host and Prometheus alerts on the NodeStats server' })
            .isChecked(),
    )
}
