export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    const server = page.getByRole('checkbox', { name: 'Evaluate host and Prometheus alerts on the NodeStats server' })
    if (!(await server.isChecked())) await server.click()
    const recovery = page.getByRole('checkbox', { name: 'Notify on recovery' })
    console.log('recovery enabled', await recovery.isEnabled())
    if (!(await recovery.isChecked())) await recovery.click()
    await page.waitForTimeout(2000)
    console.log('server', await server.isChecked(), 'recovery', await recovery.isChecked())
    await page.waitForTimeout(75000)
    await page.goto('http://127.0.0.1:41800/user')
    await page.getByRole('button', { name: 'Notifications' }).click()
    await page.waitForTimeout(1500)
    console.log(
        await page
            .locator('body')
            .ariaSnapshot()
            .then((t) => t.split('\n').slice(0, 60).join('\n')),
    )
    await page.screenshot({ path: '/tmp/bell.png' })
}
