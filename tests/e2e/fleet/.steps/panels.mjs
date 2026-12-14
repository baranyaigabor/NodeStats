import { mkdirSync } from 'node:fs'
import { openNode } from '../support/workspace.mjs'

const NODES = (process.env.NODES ?? 'fleet-mac').split(',')

export default async ({ page }) => {
    mkdirSync('/tmp/panels', { recursive: true })
    for (const name of NODES) {
        await openNode(page, name)
        await page.waitForTimeout(5000)
        const panels = page.locator('section.section-panel')
        const count = await panels.count()
        for (let index = 0; index < count; index += 1) {
            const panel = panels.nth(index)
            const title = await panel.getAttribute('aria-label')
            await panel.scrollIntoViewIfNeeded()
            await page.waitForTimeout(400)
            const text = (await panel.innerText()).replace(/\s+/g, ' ').slice(0, 420)
            console.log(`[${name}] ${title}: ${text}`)
            await panel.screenshot({ path: `/tmp/panels/${name}-${title.replace(/\s+/g, '-')}.png` })
        }
    }
}
