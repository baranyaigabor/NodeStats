import { openNode } from '../support/workspace.mjs'
import { panelFrame } from '../support/panels.mjs'
export default async ({ page }) => {
    await openNode(page, 'fleet-mac')
    await page.waitForTimeout(8000)
    const frame = panelFrame(page, 'Benchmark')
    await frame.scrollIntoViewIfNeeded()
    console.log((await frame.innerText()).replace(/\s+/g, ' ').slice(0, 900))
    await frame.screenshot({ path: '/tmp/bench-panel2.png' })
}
