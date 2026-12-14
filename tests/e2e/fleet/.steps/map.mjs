import { openNode } from '../support/workspace.mjs'
import { openView, panelFrame } from '../support/panels.mjs'

export default async ({ page }) => {
    await openNode(page, process.env.NODE ?? 'fleet-mac')
    const frame = await openView(page, 'Service map')
    await page.waitForTimeout(3000)
    const nodes = await frame
        .locator('[data-node]')
        .evaluateAll((els) =>
            els.map((e) => `${e.getAttribute('data-node')} :: ${e.textContent.replace(/\s+/g, ' ').trim()}`),
        )
    console.log('nodes', nodes.length)
    console.log(nodes.filter((n) => /e2e/i.test(n)).join('\n'))
    const edges = await frame.locator('[data-edge], .map-edge').count()
    console.log('edges', edges)
    const first = frame
        .locator('[data-node]')
        .filter({ hasText: /e2e-fleet-api|api/ })
        .first()
    console.log('api node count', await frame.locator('[data-node]').filter({ hasText: /e2e/ }).count())
    const target = frame.locator('[data-node]').filter({ hasText: 'e2e-fleet-api' }).first()
    if (await target.count()) {
        await target.click()
        await page.waitForTimeout(1500)
        const drawer = await page.locator('aside, [role=dialog], .map-drawer').allInnerTexts()
        console.log('drawer', drawer.join(' || ').replace(/\s+/g, ' ').slice(0, 1200))
    }
    await page.screenshot({ path: '/tmp/map.png' })
    console.log((await frame.innerText()).replace(/\s+/g, ' ').slice(700, 2400))
}
