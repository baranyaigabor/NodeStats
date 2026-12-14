import { startSpinner, spinnerRunning, removeSpinner } from '../../../../infrastructure/e2e-fleet/agent-control.mjs'
export default async ({ page }) => {
    const tree = await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()
    const node = tree.nodes.find((n) => n.name === 'fleet-mac')
    const name = startSpinner('mac')
    let found
    for (let i = 0; i < 20 && !found; i += 1) {
        const tasks = await (await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks`)).json()
        found = tasks.processes.find((p) => p.name === name)
        if (!found) await page.waitForTimeout(2000)
    }
    const r = await page.request.post(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks/force-quit`, {
        data: { pid: found.pid, started: found.started },
        headers: { origin: 'http://127.0.0.1:41800' },
    })
    console.log('force-quit', r.status())
    for (let i = 0; i < 8; i += 1) {
        await page.waitForTimeout(2500)
        const tasks = await (await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks`)).json()
        console.log(i, 'job', JSON.stringify(tasks.job), 'running', spinnerRunning('mac'))
    }
    removeSpinner('mac')
}
