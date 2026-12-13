const maxResponseBytes = 4 * 1024 * 1024

function queryUrl(value) {
    const invalidUrl = () => new Error('Enter a valid HTTP or HTTPS Prometheus query URL.')
    if (typeof value !== 'string' || value.length > 8192) throw invalidUrl()

    const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1]
    if (!authority || authority.includes('@') || /[\s\\#]/.test(value)) throw invalidUrl()

    let url
    try {
        url = new URL(value)
    } catch {
        throw invalidUrl()
    }
    const metadata = /\/api\/v1\/label\/(?:__name__|instance|service|job)\/values$/.test(url.pathname)
    const query = /\/api\/v1\/query(?:_range)?$/.test(url.pathname)
    if ((!query && !metadata) || /%2f|%5c/i.test(url.pathname) || url.href.length > 8192) throw invalidUrl()

    if (metadata) {
        const start = Number(url.searchParams.get('start'))
        const end = Number(url.searchParams.get('end'))
        const selector = url.searchParams.get('match[]')
        if (
            !url.searchParams.has('start') ||
            !url.searchParams.has('end') ||
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start < 0 ||
            end <= start ||
            end > 8.64e12 ||
            end - start > 30 * 86_400 ||
            (selector !== null && !/^\{__name__="(?:[^"\\]|\\.)+"\}$/.test(selector))
        )
            throw invalidUrl()
        url.search = new URLSearchParams({ start: String(start), end: String(end), limit: '200' }).toString()
        if (selector) url.searchParams.set('match[]', selector)
    }
    return url
}

async function queryPrometheus(value) {
    const url = queryUrl(value)
    const signal = AbortSignal.timeout(15_000)
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            credentials: 'omit',
            redirect: 'manual',
            cache: 'no-store',
            signal,
        })
        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel()
            throw new Error('Prometheus redirected the request. Enter the final server URL.')
        }
        const decoder = new TextDecoder()
        let bytes = 0
        let body = ''
        for await (const chunk of response.body ?? []) {
            bytes += chunk.byteLength
            if (bytes > maxResponseBytes)
                throw new Error('The Prometheus response is too large. Narrow the query or time range.')
            body += decoder.decode(chunk, { stream: true })
        }
        return { status: response.status, body: body + decoder.decode() }
    } catch (error) {
        if (signal.aborted) throw new Error('The Prometheus request timed out.', { cause: error })
        if (error instanceof TypeError) throw new Error('Could not reach the Prometheus server.', { cause: error })
        throw error
    }
}

module.exports = { queryPrometheus }
