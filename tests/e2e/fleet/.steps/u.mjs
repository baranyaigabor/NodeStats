export default async ({ page }) => {
    page.on('response', async (r) => {
        if (r.url().includes('/alerts/settings') && r.request().method() === 'PUT')
            console.log('PUT', r.request().postData()?.slice(0, 600))
    })
    await page.goto('http://127.0.0.1:41800/user')
    await page.waitForTimeout(6000)
    await page.getByRole('button', { name: /^Notifications/ }).click()
    await page.waitForTimeout(3000)
}
