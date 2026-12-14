import { api, findNode } from '../support/api.mjs'
export default async ({ page }) => {
    const node = await findNode(page, 'fleet-mac')
    const { body } = await api(page, `/monitor/nodes/${node.id}/drift`)
    console.log(JSON.stringify(body.baselines))
    for (const e of body.events)
        console.log(e.detectedAt, e.scope, e.category, e.subject, e.attribute, e.change, e.oldValue, '->', e.newValue)
}
