export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    const email = page.getByRole('region', { name: 'Email' })
    await email.getByRole('button', { name: 'Set up Email' }).click()
    await page.waitForTimeout(800)
    console.log(await email.ariaSnapshot())
    await email.screenshot({ path: '/tmp/email.png' })
    const group = page.getByText('When data is missing')
    await group.click()
    await page.waitForTimeout(500)
    const alert = page.getByRole('region', { name: 'Alert rules' })
    console.log((await alert.ariaSnapshot()).split('\n').slice(-30).join('\n'))
    await alert.screenshot({ path: '/tmp/alertrules.png' })
}
