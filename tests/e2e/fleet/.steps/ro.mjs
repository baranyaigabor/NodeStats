import { writeAgentConfig } from '../../../../infrastructure/e2e-fleet/agent-control.mjs'
const B = 'http://127.0.0.1:41800/api/monitor'
export default async ({ page }) => {
    const tree = await (await page.request.get(`${B}/tree`)).json()
    const node = tree.nodes.find((n) => n.name === 'fleet-mac')
    const show = async (label) => {
        const r = await page.request.get(`${B}/nodes/${node.id}/control`)
        console.log(label, r.status(), (await r.text()).slice(0, 900))
    }
    await show('before')
    writeAgentConfig('mac', 'read_only = true')
    for (let i = 0; i < 12; i += 1) {
        await page.waitForTimeout(5000)
        await show(`ro ${i}`)
    }
    const q = await page.request.post(`${B}/nodes/${node.id}/tasks/force-quit`, {
        data: { pid: 1, started: '1' },
        headers: { origin: 'http://127.0.0.1:41800' },
    })
    console.log('force-quit', q.status(), (await q.text()).slice(0, 400))
    const w = await page.request.post(`${B}/nodes/${node.id}/workload-actions`, {
        data: { target: { kind: 'container', id: 'x' }, action: 'restart' },
        headers: { origin: 'http://127.0.0.1:41800' },
    })
    console.log('workload', w.status(), (await w.text()).slice(0, 400))
    writeAgentConfig('mac', null)
    await page.waitForTimeout(8000)
    await show('after')
}
