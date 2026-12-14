export default async ({ page }) => {
    page.on('response', async (r) => {
        if (r.url().includes('/alerts/settings'))
            console.log(
                r.request().method(),
                r.status(),
                (await r.text()).match(/"recovery":(true|false)/)?.[0],
                (r.request().postData() ?? '').match(/"recovery":(true|false)/)?.[0],
            )
    })
    await page.goto('http://127.0.0.1:41800/desktop')
    const recovery = page.getByRole('checkbox', { name: 'Notify on recovery' })
    for (let i = 0; i < 6; i += 1) {
        console.log(i, await recovery.isChecked())
        await page.waitForTimeout(500)
    }
    await recovery.click()
    await page.waitForTimeout(1500)
    console.log('after click', await recovery.isChecked())
    await page.reload()
    for (let i = 0; i < 4; i += 1) {
        console.log('reload', i, await page.getByRole('checkbox', { name: 'Notify on recovery' }).isChecked())
        await page.waitForTimeout(500)
    }
}
