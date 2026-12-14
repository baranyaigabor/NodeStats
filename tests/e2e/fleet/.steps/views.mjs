import { mkdirSync } from 'node:fs'
import { openNode } from '../support/workspace.mjs'

const NODES = (process.env.NODES ?? 'fleet-mac').split(',')
const VIEWS = (process.env.VIEWS ?? 'Listening ports,Audit events,Service map,Drift log').split(',')

export default async ({ page }) => {
    mkdirSync('/tmp/views', { recursive: true })
    for (const name of NODES) {
        await openNode(page, name)
        for (const view of VIEWS) {
            await page.getByRole('button', { name: view, exact: true }).click()
            await page.waitForTimeout(3500)
            const panel = page.locator('section.section-panel').first()
            const text = (await panel.innerText().catch(() => '(no panel)')).replace(/\s+/g, ' ').slice(0, 700)
            console.log(`[${name}] ${view}: ${text}`)
            await page.screenshot({ path: `/tmp/views/${name}-${view.replace(/\s+/g, '-')}.png` })
        }
    }
}
