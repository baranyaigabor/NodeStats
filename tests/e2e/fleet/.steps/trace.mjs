import { startLoad, stopLoad } from '../../../../infrastructure/e2e-fleet/agent-control.mjs'
export default async ({ page }) => {
    const tree = await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()
    const node = tree.nodes.find((n) => n.name === 'fleet-ubuntu')
    startLoad('ubuntu', 4)
    const start = Date.now()
    for (let i = 0; i < 36; i += 1) {
        if (i === 14) {
            stopLoad('ubuntu')
            console.log('--- load stopped')
        }
        const live = await (await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/live`)).json()
        const cpu = live.metrics?.find((m) => m.key === 'cpu' || m.id === 'cpu')
        const overview = await (
            await page.request.get('http://127.0.0.1:41800/api/monitor/alerts/overview?events=3')
        ).json()
        const incident = overview.incidents
            .filter((x) => x.nodeName === 'fleet-ubuntu')
            .map((x) => `${x.rule}:${x.state}`)
        console.log(
            Math.round((Date.now() - start) / 1000),
            'cpu',
            JSON.stringify(cpu ?? live.metrics?.slice(0, 2)).slice(0, 120),
            incident.join(','),
            overview.events
                .filter((e) => e.nodeName === 'fleet-ubuntu')
                .slice(0, 2)
                .map((e) => `${e.at.slice(11, 19)} ${e.transition} ${e.suppressedReason}`)
                .join(' | '),
        )
        await page.waitForTimeout(5000)
    }
    stopLoad('ubuntu')
}
