import { openNode } from '../support/workspace.mjs'
import { panelFrame } from '../support/panels.mjs'
export default async ({ page }) => {
    await openNode(page, 'fleet-mac')
    const frame = panelFrame(page, 'Benchmark')
    await frame.scrollIntoViewIfNeeded()
    await frame.getByRole('button', { name: /Run benchmark/ }).click()
    const dialog = page.getByRole('alertdialog')
    console.log('DIALOG', (await dialog.innerText()).replace(/\s+/g, ' ').slice(0, 900))
    await dialog.getByRole('checkbox', { name: 'Memory' }).uncheck()
    await dialog.getByRole('checkbox', { name: 'Disk' }).uncheck()
    await dialog.getByRole('button', { name: /Start for up to/ }).click()
    for (let i = 0; i < 24; i += 1) {
        await page.waitForTimeout(5000)
        console.log(i * 5, (await frame.innerText()).replace(/\s+/g, ' ').slice(0, 520))
    }
    await frame.screenshot({ path: '/tmp/bench-panel.png' })
}
