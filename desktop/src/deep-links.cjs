const nodeIdPattern = /^[a-z0-9_-]{1,128}$/i
const maxAccountLength = 128
const maxLinkLength = 8192
const maxCompareQueryLength = 2048
const compareParameters = new Set(['t', 'from', 'to', 'ch', 'u'])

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

/**
 * Tells whether a parsed application link opens a comparison.
 *
 * Only the structure is checked here: the host, the absence of credentials, path and fragment, the length of the
 * query, and that every parameter is a known comparison parameter used once. The page validates the values and the
 * account when it opens, so a damaged or foreign link never loads data.
 *
 * @param {URL} url The parsed link.
 * @param {string} value The link as it was received.
 * @returns {boolean} `true` when the link is a well formed comparison link.
 */
function isCompareLink(url, value) {
    if (url.host !== 'compare' || url.username || url.password || url.hash) return false
    if (
        !['', '/'].includes(url.pathname) ||
        value.length > maxLinkLength ||
        url.search.length > maxCompareQueryLength + 1
    )
        return false
    const names = [...url.searchParams.keys()]
    return names.every((name) => compareParameters.has(name)) && new Set(names).size === names.length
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
            value.length <= maxLinkLength
        if (!workspace && !isCompareLink(url, value) && !['auth', 'reset'].includes(url.hostname)) return false
        if (!deliver(value)) pending.push(value)
        return true
    }
    return {
        receive,
        next: () => pending.shift() ?? null,
        hasPending: () => pending.length > 0,
    }
}
module.exports = { createDeepLinks, isCompareLink, workspaceNodePath }
