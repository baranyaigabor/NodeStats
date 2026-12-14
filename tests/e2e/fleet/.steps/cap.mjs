import { writeAgentConfig } from '../../../../infrastructure/e2e-fleet/agent-control.mjs'
export default async ({ page }) => {
    await page.getByRole('button', { name: 'fleet-mac Online' }).waitFor()
    const started = Date.now()
    writeAgentConfig('mac', 'allow_updater = true')
    for (let i = 0; i < 40; i += 1) {
        await page.getByRole('button', { name: 'Actions for fleet-mac' }).click()
        await page.getByRole('menuitem', { name: 'Manage node' }).click()
        await page.waitForTimeout(1200)
        const visible = await page.getByRole('region', { name: 'Agent update' }).count()
        console.log(Math.round((Date.now() - started) / 1000), 's visible', visible)
        if (visible) break
        await page.keyboard.press('Escape')
        await page.waitForTimeout(3000)
    }
    writeAgentConfig('mac', null)
}
