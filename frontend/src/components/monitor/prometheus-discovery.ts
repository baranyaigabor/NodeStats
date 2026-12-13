import { isDesktop } from '@/lib/native/platform'
import { monitor } from './data'
import { prometheusBaseUrl, readPrometheusResponse } from './prometheus-query'
import type { PrometheusConnection } from './prometheus-transport'

const maxValues = 200
const maxValueLength = 256
const maxRangeMs = 30 * 86_400_000

export type PrometheusDiscoveryRequest = {
    label: '__name__' | 'instance' | 'service' | 'job'
    metric?: string
    start: number
    end: number
}

function cleanValues(values: unknown): string[] {
    if (!Array.isArray(values)) throw new Error('Prometheus returned invalid label values.')
    const selected = values
        .filter(
            (value): value is string => typeof value === 'string' && value.length > 0 && value.length <= maxValueLength,
        )
        .slice(0, maxValues)
    return [...new Set(selected)].sort()
}

export async function discoverPrometheus(
    connection: PrometheusConnection,
    request: PrometheusDiscoveryRequest,
    signal?: AbortSignal,
): Promise<string[]> {
    const { label, metric, start, end } = request
    if (!['__name__', 'instance', 'service', 'job'].includes(label))
        throw new Error('Choose a supported Prometheus label.')
    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        end - start > maxRangeMs
    )
        throw new Error('Choose a valid time range of up to 30 days.')
    if (metric && metric.length > maxValueLength) throw new Error('The Prometheus metric name is too long.')

    if (connection.kind === 'managed') {
        const result = await monitor<{ values: string[] }>('/prometheus/metadata', 'POST', request, signal)
        return cleanValues(result.values)
    }
    const url = prometheusBaseUrl(connection.endpoint)
    url.pathname = url.pathname.replace(/\/+$/, '') + '/api/v1/label/' + label + '/values'
    url.search = new URLSearchParams({
        start: String(start / 1000),
        end: String(end / 1000),
        limit: String(maxValues),
    }).toString()
    if (metric) url.searchParams.set('match[]', '{__name__=' + JSON.stringify(metric) + '}')
    if (url.href.length > 8192) throw new Error('The server URL or metric name is too long.')

    signal?.throwIfAborted()
    let status: number
    let body: string
    if (isDesktop) {
        const native = window.nodeStatsDesktop?.queryPrometheus
        if (!native) throw new Error('Prometheus connections require an updated NodeStats desktop app.')
        const reply = await native(url.href)
        signal?.throwIfAborted()
        status = reply.status
        body = reply.body
    } else {
        const timeout = AbortSignal.timeout(15_000)
        const response = await fetch(url, {
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
        status = response.status
        body = await readPrometheusResponse(response)
    }
    if (status < 200 || status >= 300) throw new Error('Prometheus could not return its label values.')
    let reply: { status?: unknown; data?: unknown } | null
    try {
        reply = JSON.parse(body)
    } catch {
        throw new Error('Prometheus returned invalid label values.')
    }
    if (reply?.status !== 'success') throw new Error('Prometheus returned invalid label values.')
    return cleanValues(reply.data)
}

export { applyPrometheusFilters, type PrometheusDashboardFilters } from './prometheus-query'
