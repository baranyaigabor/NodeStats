import { z } from 'zod'
import type { PrometheusConnection } from './prometheus-transport'

const maxDashboards = 12
export const maxDashboardPanels = 8

export const prometheusPanelForm = z.object({
    title: z.string().trim().min(1, 'Enter a panel title.').max(80),
    expression: z.string().trim().min(1, 'Enter a PromQL expression.').max(2048),
    unit: z.string().trim().max(24),
    visualization: z.enum(['series', 'stat', 'table']),
})

const connectionSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('managed') }),
    z.object({
        kind: z.literal('direct'),
        endpoint: z
            .string()
            .trim()
            .max(1024)
            .refine((value) => {
                const url = URL.parse(value)
                return Boolean(
                    url &&
                    (url.protocol === 'https:' || url.protocol === 'http:') &&
                    !url.username &&
                    !url.password &&
                    !/[?#]/.test(url.href),
                )
            }, 'Enter an HTTP or HTTPS source URL without credentials, a query string, or a fragment.'),
    }),
])

export const prometheusDashboardName = z.string().trim().min(1, 'Enter a dashboard name.').max(80)
const panelSchema = prometheusPanelForm.extend({ id: z.uuid() })
const dashboardSchema = z.object({
    id: z.uuid(),
    title: prometheusDashboardName,
    connection: connectionSchema.optional(),
    metricScope: z
        .string()
        .regex(/^[a-zA-Z_:][a-zA-Z0-9_:]*$/)
        .max(240)
        .optional(),
    panels: z.array(panelSchema).max(maxDashboardPanels),
})
const storeSchema = z.object({ version: z.literal(1), dashboards: z.array(dashboardSchema).max(maxDashboards) })

export type PrometheusDashboard = z.infer<typeof dashboardSchema>
export type PrometheusPanel = z.infer<typeof panelSchema>
export type PrometheusPanelForm = z.infer<typeof prometheusPanelForm>

export function readPrometheusDashboards(raw: string | null): PrometheusDashboard[] {
    if (!raw) return []
    if (raw.length > 512_000) throw new Error('The saved dashboards exceed the storage limit.')
    let data: unknown
    try {
        data = JSON.parse(raw)
    } catch {
        throw new Error('The saved Prometheus dashboards could not be read.')
    }
    const result = storeSchema.safeParse(data)
    if (!result.success) throw new Error('The saved Prometheus dashboards use an unsupported format.')
    return result.data.dashboards
}

export function writePrometheusDashboards(dashboards: PrometheusDashboard[]): string {
    if (dashboards.length > maxDashboards) throw new Error('Keep at most 12 Prometheus dashboards on this device.')
    return JSON.stringify(storeSchema.parse({ version: 1, dashboards }))
}

export function samePrometheusConnection(a?: PrometheusConnection, b?: PrometheusConnection): boolean {
    if (!a || !b) return a === b
    if (a.kind === 'managed') return b.kind === 'managed'
    const endpoint = (value: string) => (URL.parse(value)?.href ?? value).replace(/\/+$/, '')
    return b.kind === 'direct' && endpoint(a.endpoint) === endpoint(b.endpoint)
}

export function newPrometheusDashboard(title: string, connection?: PrometheusConnection): PrometheusDashboard {
    const parsed = dashboardSchema.safeParse({ id: crypto.randomUUID(), title, connection, panels: [] })
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Could not create the dashboard.')
    return parsed.data
}

export function metricPrometheusExpression(metric: string): string {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(metric)) throw new Error('Choose a valid Prometheus metric.')
    return metric + '{instance=~"{{host}}",{{serviceLabel}}=~"{{service}}"}'
}

export function makeCheckoutDashboard(connection?: PrometheusConnection): PrometheusDashboard {
    const requests = metricPrometheusExpression('checkout_requests_total')
    const failures = metricPrometheusExpression('checkout_failed_requests_total')
    const make = (title: string, expression: string, unit: string): PrometheusPanel => ({
        id: crypto.randomUUID(),
        title,
        expression,
        unit,
        visualization: 'series',
    })
    return {
        ...newPrometheusDashboard('Checkout service', connection),
        metricScope: 'checkout_requests_total',
        panels: [
            make('Request rate', `rate(${requests}[5m])`, 'req/s'),
            make('Error rate', `100 * rate(${failures}[5m]) / rate(${requests}[5m])`, '%'),
            make('p95 latency', '1000 * ' + metricPrometheusExpression('checkout_latency_p95_seconds'), 'ms'),
            make('CPU usage', '100 * ' + metricPrometheusExpression('checkout_cpu_usage_ratio'), '%'),
        ],
    }
}

export function latestPrometheusRows(
    result: Array<{ key: string; label: string }>,
    points: Array<{ at: number } & Record<string, number | null>>,
) {
    return result.flatMap(({ key, label }) => {
        for (let index = points.length - 1; index >= 0; index--) {
            const point = points[index]
            const value = point[key]
            if (value != null && Number.isFinite(value)) return [{ key, label, value, at: point.at }]
        }
        return []
    })
}
