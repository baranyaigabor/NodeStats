import { api, findNode } from '../support/api.mjs'
export default async ({ page }) => {
    const node = await findNode(page, 'fleet-windows')
    const { body } = await api(page, `/monitor/nodes/${node.id}/tasks`)
    const users = [...new Set(body.processes.map((p) => p.user))].slice(0, 6)
    console.log(users.map((u) => String(u).slice(0, 160)))
    const mac = await findNode(page, 'fleet-mac')
    const m = await api(page, `/monitor/nodes/${mac.id}/tasks`)
    console.log([...new Set(m.body.processes.map((p) => p.user))].slice(0, 4))
}
