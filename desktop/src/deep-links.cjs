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
module.exports = { createDeepLinks }
