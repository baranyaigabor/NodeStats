import { api, findNode } from '../support/api.mjs'
export default async ({ page }) => {
    const node = await findNode(page, 'fleet-mac')
    const { status, body } = await api(page, `/monitor/nodes/${node.id}/service-map`)
    console.log(status, Object.keys(body))
    const map = body.map ?? body.current ?? body
    console.log(Object.keys(map))
    const edges = (map.edges ?? []).filter((e) => /e2e-fleet-(api|cache|web)/.test(e.from + e.to))
    console.log(JSON.stringify(edges))
    const snaps = await api(page, `/monitor/nodes/${node.id}/service-map/snapshots`)
    console.log(snaps.status, JSON.stringify(snaps.body).slice(0, 400))
}
