import { startSpinner, removeSpinner } from '../../../../infrastructure/e2e-fleet/agent-control.mjs'
export default async ({ page }) => {
    const tree = await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()
    const node = tree.nodes.find((n) => n.name === 'fleet-windows')
    startSpinner('windows')
    await page.waitForTimeout(8000)
    const tasks = await (await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks`)).json()
    console.log(JSON.stringify(tasks.processes.slice(0, 6).map((p) => [p.name, p.user])))
    removeSpinner('windows')
}
