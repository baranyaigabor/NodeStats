import { openNode } from '../support/workspace.mjs'
import { openView, shootPanel } from '../support/panels.mjs'
export default async ({ page }) => {
    await openNode(page, 'fleet-debian')
    const frame = await openView(page, 'Audit events')
    await page.waitForTimeout(3000)
    await shootPanel(frame, { project: { name: 'tmp' } }, 'shot-b')
}
