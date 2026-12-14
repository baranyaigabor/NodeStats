import { api, findNode } from '../support/api.mjs'
import { openNode } from '../support/workspace.mjs'
export default async ({ page }) => {
    await openNode(page, 'fleet-mac')
    const node = await findNode(page, 'fleet-mac')
    const { body } = await api(page, `/monitor/nodes/${node.id}/service-map`)
    console.log(body.state, body.partial, body.freshness, JSON.stringify(body.engines))
    const names = body.graph.nodes.map((n) => n.id)
    console.log(names.length, names.filter((n) => n.includes('e2e-fleet')).join('\n'))
    for (const e of body.graph.edges.filter((e) => `${e.from}${e.to}`.includes('e2e-fleet'))) console.log(e.type, e.relation, e.from.split('/').slice(-2).join('/'), '->', e.to.split('/').slice(-2).join('/'))
}
