import { ORIGINS } from './bed.mjs'

/**
 * Calls the bed API with the session cookie of the signed-in page.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} path API path below `/api`, starting with a slash.
 * @param {{ method?: string, data?: unknown }} [options] HTTP method and JSON body.
 * @returns {Promise<{ status: number, body: any }>} The status and the parsed JSON body (null when empty).
 */
export async function api(page, path, { method = 'GET', data } = {}) {
    const response = await page.request.fetch(`${ORIGINS.local}/api${path}`, {
        method,
        data,
        headers: { origin: ORIGINS.local },
    })
    const text = await response.text()
    return { status: response.status(), body: text ? JSON.parse(text) : null }
}

/**
 * Finds a fleet node of the account by its name.
 *
 * @param {import('@playwright/test').Page} page Signed-in browser page.
 * @param {string} name Node name such as `fleet-debian`.
 * @returns {Promise<{ id: string, name: string }>} The node.
 */
export async function findNode(page, name) {
    const { body } = await api(page, '/monitor/tree')
    const node = body.nodes.find((candidate) => candidate.name === name)
    if (!node) throw new Error(`No node named ${name}`)
    return node
}
