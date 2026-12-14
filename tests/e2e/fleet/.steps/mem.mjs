export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    const region = page.getByRole('region', { name: 'Sustained memory growth' })
    await region.getByRole('button', { name: 'Enable the Sustained memory growth template' }).click()
    await page.waitForTimeout(1500)
    console.log(await region.innerText())
    await region.screenshot({ path: '/tmp/mem.png' })
}
