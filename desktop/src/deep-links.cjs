const nodeIdPattern = /^[a-z0-9_-]{1,128}$/i
const maxAccountLength = 128

/**
 * Builds the workspace path that opens the detail page of one node.
 *
 * The account travels with the link so that a stale panel cannot open a node of a different signed-in account. The
 * local machine belongs to no account, so its link carries none.
 *
 * @param {{ nodeId: unknown, account?: string | null }} target Node identifier and the account that owns it.
 * @returns {string | null} The path with its query, or `null` when the node identifier is malformed.
 */
function workspaceNodePath({ nodeId, account }) {
    if (typeof nodeId !== 'string' || !nodeIdPattern.test(nodeId)) return null
    const query = new URLSearchParams({ node: nodeId })
    if (typeof account === 'string' && account && account.length <= maxAccountLength) query.set('account', account)
    return '/?' + query.toString()
}

function createDeepLinks(scheme, deliver) {
    const pending = []
    function receive(value) {
        let url
        try {
            url = new URL(value)
        } catch {
            return false
        }
        if (url.protocol !== scheme + ':') return false
        const workspace =
            url.host === 'workspace' &&
            !url.username &&
            !url.password &&
            !url.hash &&
            ['', '/'].includes(url.pathname) &&
            value.length <= 8192
        if (!workspace && !['auth', 'reset'].includes(url.hostname)) return false
        if (!deliver(value)) pending.push(value)
        return true
    }
    return {
        receive,
        next: () => pending.shift() ?? null,
        hasPending: () => pending.length > 0,
    }
}
module.exports = { createDeepLinks, workspaceNodePath }
