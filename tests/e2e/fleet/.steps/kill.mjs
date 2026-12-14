import { startSpinner, spinnerRunning, removeSpinner } from '../../../../infrastructure/e2e-fleet/agent-control.mjs'
export default async ({ page }) => {
    const tree = await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()
    for (const member of ['mac', 'ubuntu', 'debian', 'windows']) {
        const node = tree.nodes.find((n) => n.name === `fleet-${member}`)
        const name = startSpinner(member)
        console.log(member, 'started', name, spinnerRunning(member))
        let found
        for (let i = 0; i < 20 && !found; i += 1) {
            const tasks = await (
                await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks`)
            ).json()
            found = tasks.processes.find((p) => p.name === name)
            if (!found) await page.waitForTimeout(2000)
        }
        console.log(member, 'found', JSON.stringify(found)?.slice(0, 300))
        if (found) {
            const r = await page.request.post(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks/force-quit`, {
                data: { pid: found.pid, started: found.started },
                headers: { origin: 'http://127.0.0.1:41800' },
            })
            console.log(member, 'force-quit', r.status(), (await r.text()).slice(0, 300))
            for (let i = 0; i < 10; i += 1) {
                await page.waitForTimeout(2000)
                if (!spinnerRunning(member)) break
            }
            console.log(member, 'still running', spinnerRunning(member))
        }
        removeSpinner(member)
    }
}
