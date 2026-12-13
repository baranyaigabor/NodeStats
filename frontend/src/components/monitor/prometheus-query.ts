const maxResponseBytes = 4 * 1024 * 1024
const maxSeries = 20
const maxIntervals = 600
const maxUrlLength = 8192

export function prometheusBaseUrl(endpoint: string): URL {
    const server = endpoint.trim()
    let url: URL
    try {
        url = new URL(server)
    } catch {
        throw new Error('Enter a Prometheus server URL, such as http://localhost:9090.')
    }

    if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        /[?#]/.test(url.href) ||
        /%2f|%5c/i.test(url.pathname) ||
        server.includes('\\')
    )
        throw new Error('Use an HTTP or HTTPS server URL without credentials, a query string, or a fragment.')
    return url
}

export function prometheusRangeUrl(
    endpoint: string,
    expression: string,
    { start, end }: { start: number; end: number },
): URL {
    const url = prometheusBaseUrl(endpoint)
    const query = expression.trim()
    if (!query) throw new Error('Enter a PromQL expression.')
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Choose a valid time range.')

    url.pathname = url.pathname.replace(/\/+$/, '') + '/api/v1/query_range'
    url.search = new URLSearchParams({
        query,
        start: String(start / 1000),
        end: String(end / 1000),
        step: String(Math.max(1, Math.ceil((end - start) / (1000 * maxIntervals)))),
        timeout: '10s',
        limit: String(maxSeries + 1),
    }).toString()
    if (url.href.length > maxUrlLength) throw new Error('The server URL or PromQL expression is too long.')
    return url
}

export async function readPrometheusResponse(response: Response): Promise<string> {
    if (!response.body) return ''
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const chunks: string[] = []
    let bytes = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) return chunks.join('') + decoder.decode()
            bytes += value.byteLength
            if (bytes > maxResponseBytes) {
                void reader.cancel().catch(() => undefined)
                throw new Error('Prometheus returned too much data. Narrow the query or time range.')
            }
            chunks.push(decoder.decode(value, { stream: true }))
        }
    } finally {
        reader.releaseLock()
    }
}

type Series = { key: string; label: string }
type Point = { at: number } & Record<string, number | null>
type Result = { series: Series[]; points: Point[]; warnings: string[]; hasSamples: boolean }

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
}

function messages(value: unknown): string[] {
    return Array.isArray(value)
        ? value
              .filter((message): message is string => typeof message === 'string' && Boolean(message.trim()))
              .slice(0, 10)
              .map((message) => message.slice(0, 1000))
        : []
}

function seriesLabel(metric: unknown, index: number) {
    const labels = Object.entries(object(metric) ?? {})
        .filter(([name, value]) => name !== '__name__' && typeof value === 'string')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, value]) => name + '=' + JSON.stringify(value))
    const metricName = object(metric)?.__name__
    const name = typeof metricName === 'string' ? metricName : ''
    return name + (labels.length ? '{' + labels.join(', ') + '}' : '') || 'Series ' + (index + 1)
}

function jsonObject(body: string) {
    try {
        return object(JSON.parse(body))
    } catch {
        return undefined
    }
}

export function parsePrometheusRange(status: number, body: string, expectedIntervalMs = 0): Result {
    const response = jsonObject(body)
    if (response?.status === 'error' && typeof response.error === 'string' && response.error.trim())
        throw new Error(response.error.slice(0, 1000))
    if (status < 200 || status >= 300) throw new Error('Prometheus returned HTTP ' + status + '.')

    const data = object(response?.data)
    if (response?.status !== 'success' || data?.resultType !== 'matrix' || !Array.isArray(data.result))
        throw new Error('The server did not return a Prometheus range query result. Check the server URL.')

    const warnings = [...messages(response.warnings), ...messages(response.infos)]
    if (data.result.length > maxSeries)
        warnings.push('Showing the first 20 series. Narrow the query to see fewer series.')

    const series: Series[] = []
    const pointsByTime = new Map<number, Point>()
    let hasHistograms = false
    let hasExtraSamples = false
    for (const [index, rawSeries] of data.result.slice(0, maxSeries).entries()) {
        const item = object(rawSeries)
        const values = Array.isArray(item?.values) ? item.values : []
        const histograms = Array.isArray(item?.histograms) ? item.histograms : []
        if (histograms.length) hasHistograms = true
        if (!values.length) continue

        const key = 'series' + index
        series.push({ key, label: seriesLabel(item?.metric, index) })
        if (values.length > maxIntervals + 1 || histograms.length > maxIntervals + 1) hasExtraSamples = true
        for (const [samples, histogram] of [
            [values, false],
            [histograms, true],
        ] as const) {
            for (const sample of samples.slice(0, maxIntervals + 1)) {
                if (!Array.isArray(sample) || typeof sample[0] !== 'number') continue
                const at = sample[0] * 1000
                if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) continue

                const value = !histogram && typeof sample[1] === 'string' && sample[1].trim() ? Number(sample[1]) : NaN
                const point = pointsByTime.get(at) ?? { at }
                point[key] = Number.isFinite(value) ? value : null
                pointsByTime.set(at, point)
            }
        }
    }

    if (hasHistograms)
        warnings.push(
            'Native histogram samples are skipped. Use a numeric result such as histogram_count() to chart them.',
        )
    if (hasExtraSamples) warnings.push('The server returned extra samples. Narrow the time range to see full results.')

    const points: Point[] = []
    let hasSamples = false
    for (const point of [...pointsByTime.values()].sort((a, b) => a.at - b.at)) {
        const previous = points.at(-1)
        const gap: Point | undefined =
            previous && expectedIntervalMs > 0 && point.at - previous.at > expectedIntervalMs + 1
                ? { at: previous.at + expectedIntervalMs }
                : undefined
        for (const { key } of series) {
            if (gap) gap[key] = null
            point[key] ??= null
            if (point[key] !== null) hasSamples = true
        }
        if (gap) points.push(gap)
        points.push(point)
    }
    return { series, points, warnings, hasSamples }
}

export type PrometheusDashboardFilters = {
    host?: string
    service?: string
    serviceLabel?: 'service' | 'job'
}

function literalRegex(label: string | undefined) {
    if (!label) return '.*'
    const regex = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Quoted PromQL strings add an escaping layer on top of the regular expression.
    return JSON.stringify(regex).slice(1, -1).replaceAll('`', '\\u0060').replaceAll("'", '\\u0027')
}

export function applyPrometheusFilters(template: string, filters: PrometheusDashboardFilters): string {
    return template.replace(
        /(^|[,{}\s])(instance|service|job|\{\{serviceLabel\}\})(\s*=~\s*)"\{\{(host|service)\}\}"/g,
        (match, prefix: string, label: string, operator: string, key: 'host' | 'service') => {
            if ((label === 'instance') !== (key === 'host')) return match
            const labelName =
                label === '{{serviceLabel}}' ? (filters.serviceLabel === 'job' ? 'job' : 'service') : label
            return prefix + labelName + operator + '"' + literalRegex(filters[key]) + '"'
        },
    )
}
