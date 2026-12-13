import { isDesktop } from '@/lib/native/platform'
import { monitor } from './data'
import { parsePrometheusRange, prometheusRangeUrl, readPrometheusResponse } from './prometheus-query'

export type PrometheusConnection = { kind: 'managed' } | { kind: 'direct'; endpoint: string }

export function prometheusConnectionKey(connection: PrometheusConnection): string {
    if (connection.kind === 'managed') return 'managed'
    const url = URL.parse(connection.endpoint)
    return 'direct:' + (url?.href ?? connection.endpoint).replace(/\/+$/, '')
}

export async function runPrometheusRange(
    connection: PrometheusConnection,
    expression: string,
    bounds: { start: number; end: number },
    signal?: AbortSignal,
) {
    const timeout = AbortSignal.timeout(15_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
        requestSignal.throwIfAborted()
        if (connection.kind === 'managed') {
            const reply = await monitor<{ status: number; body: string; step: number }>(
                '/prometheus/query',
                'POST',
                { expression, ...bounds },
                requestSignal,
            )
            requestSignal.throwIfAborted()
            return parsePrometheusRange(reply.status, reply.body, reply.step * 1000)
        }

        const url = prometheusRangeUrl(connection.endpoint, expression, bounds)
        const interval = Number(url.searchParams.get('step')) * 1000
        if (isDesktop) {
            const native = window.nodeStatsDesktop?.queryPrometheus
            if (!native) throw new Error('Prometheus connections require an updated NodeStats desktop app.')
            const reply = await native(url.href).catch((failure: unknown) => {
                if (failure instanceof Error)
                    throw new Error(failure.message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
                throw failure
            })
            requestSignal.throwIfAborted()
            return parsePrometheusRange(reply.status, reply.body, interval)
        }

        const response = await fetch(url, {
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
            signal: requestSignal,
        }).catch((failure: unknown) => {
            if (requestSignal.aborted) throw failure
            throw new Error('Could not reach Prometheus. Check its URL and the browser’s connection permissions.')
        })
        const body = await readPrometheusResponse(response)
        requestSignal.throwIfAborted()
        return parsePrometheusRange(response.status, body, interval)
    } catch (failure) {
        if (timeout.aborted && !signal?.aborted) throw new Error('The Prometheus query timed out.', { cause: failure })
        throw failure
    }
}
