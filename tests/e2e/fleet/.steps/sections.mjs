import { api, findNode } from '../support/api.mjs'
export default async ({ page }) => {
    for (const name of ['fleet-debian', 'fleet-mac']) {
        const node = await findNode(page, name)
        const { status, body } = await api(page, `/monitor/nodes/${node.id}/sections`)
        console.log(name, status, Object.keys(body?.sections ?? body ?? {}).join(','))
        const cap = await api(page, `/monitor/nodes/${node.id}/sections/capabilities`)
        console.log(name, 'capabilities', cap.status, JSON.stringify(cap.body).slice(0, 700))
    }
}
