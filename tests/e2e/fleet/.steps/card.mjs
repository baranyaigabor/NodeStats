export default async ({ page }) => {
    await page.getByRole('button', { name: 'fleet-mac Online' }).click()
    const card = page.getByRole('region', { name: 'Energy cost' })
    await card.scrollIntoViewIfNeeded()
    await page.waitForTimeout(2500)
    console.log(JSON.stringify(await card.innerText()))
    await card.screenshot({ path: '/tmp/s-card.png' })
}
