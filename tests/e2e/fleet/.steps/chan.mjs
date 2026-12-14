export default async ({ page }) => {
    await page.goto('http://127.0.0.1:41800/desktop')
    const webhook = page.getByRole('region', { name: 'Webhook' })
    await webhook.getByRole('button', { name: 'Set up Webhook' }).click()
    await page.waitForTimeout(800)
    console.log(
        await page
            .locator('body')
            .ariaSnapshot()
            .then((t) =>
                t
                    .split('\n')
                    .filter((l) => /dialog|textbox|button|checkbox|heading/.test(l))
                    .slice(0, 80)
                    .join('\n'),
            ),
    )
    await page.screenshot({ path: '/tmp/webhook.png' })
}
