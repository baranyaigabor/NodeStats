export default async ({ page }) => {
    page.on('response', async (r) => {
        if (r.url().includes('/alerts/settings') && r.request().method() === 'PUT')
            console.log(
                'PUT',
                r.status(),
                (r.request().postData() ?? '').match(/"recovery":(true|false)/)?.[0],
                (r.request().postData() ?? '').match(/"serverEvaluation":(true|false)/)?.[0],
            )
    })
    await page.goto('http://127.0.0.1:41800/desktop')
    const recovery = page.getByRole('checkbox', { name: 'Notify on recovery' })
    await page.waitForTimeout(1500)
    console.log('initial', await recovery.isChecked())
    await recovery.click()
    await page.waitForTimeout(2000)
    console.log('after click', await recovery.isChecked())
    await recovery.click()
    await page.waitForTimeout(2000)
    console.log('after click2', await recovery.isChecked())
}
