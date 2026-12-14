export default async ({ page }) => {
    await page.getByRole('button', { name: 'fleet-ubuntu Online' }).hover()
    const buttons = await page
        .getByRole('button')
        .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || e.innerText.slice(0, 40)).filter(Boolean))
    console.log(buttons.filter((b) => /ubuntu|manage|node|more|actions/i.test(b)))
    await page
        .getByRole('button', {
            name: /fleet-ubuntu.*(actions|menu|options)|Actions for fleet-ubuntu|Manage fleet-ubuntu/i,
        })
        .first()
        .click()
        .catch((e) => console.log('no direct', e.message.slice(0, 100)))
    await page.waitForTimeout(1000)
    console.log(await page.getByRole('menuitem').allInnerTexts())
    await page.screenshot({ path: '/tmp/manage0.png' })
}
