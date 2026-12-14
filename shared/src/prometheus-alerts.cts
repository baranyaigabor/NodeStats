export const prometheusAlertIntervalMs = 30_000
export const prometheusAlertLimit = 12

export type PrometheusAlertNoData = 'keep' | 'resolve' | 'fire'

export type PrometheusAlertRule = {
    name: string
    expression: string
    comparison: 'above' | 'below'
    threshold: number
    durationSeconds: number
    noData?: PrometheusAlertNoData
}

export type PrometheusAlertState = 'waiting' | 'normal' | 'pending' | 'firing' | 'no-data' | 'error'
export type PrometheusAlertStatus = {
    state: PrometheusAlertState
    value: number | null
    checkedAt: number | null
    since: number | null
    lastFiredAt: number | null
}
export type PrometheusAlert = PrometheusAlertRule & PrometheusAlertStatus & { id: string }
export type PrometheusAlertRequest = { account: string | null; endpoint: string } & (
    | { action: 'list' }
    | { action: 'create'; rule: PrometheusAlertRule }
    | { action: 'update'; id: string; rule: PrometheusAlertRule }
    | { action: 'delete'; id: string }
)

export const initialPrometheusAlertStatus: PrometheusAlertStatus = {
    state: 'waiting',
    value: null,
    checkedAt: null,
    since: null,
    lastFiredAt: null,
}

const noDataBehaviors = new Set<unknown>(['keep', 'resolve', 'fire'])
const alertStates = new Set<PrometheusAlertState>(['waiting', 'normal', 'pending', 'firing', 'no-data', 'error'])
const finiteOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function record(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    return value as Record<string, unknown>
}

export function parsePrometheusAlertRule(input: unknown): PrometheusAlertRule {
    const body = record(input)
    const name = typeof body?.name === 'string' ? body.name.trim() : ''
    const expression = typeof body?.expression === 'string' ? body.expression.trim() : ''
    const comparison = body?.comparison
    const threshold = finiteOrNull(body?.threshold)
    const durationSeconds = finiteOrNull(body?.durationSeconds)
    if (!name || name.length > 80) throw new Error('Enter an alert name of up to 80 characters.')
    if (!expression || expression.length > 2048) throw new Error('Enter a PromQL expression of up to 2,048 characters.')
    if ((comparison !== 'above' && comparison !== 'below') || threshold === null)
        throw new Error('Choose a comparison and enter a numeric threshold.')
    if (
        durationSeconds === null ||
        !Number.isInteger(durationSeconds) ||
        durationSeconds < 0 ||
        durationSeconds > 86_400
    )
        throw new Error('Enter a whole number of seconds between 0 and 86,400.')
    const noData = body?.noData
    if (noData !== undefined && noData !== null && !noDataBehaviors.has(noData))
        throw new Error('Choose keep, resolve or fire for missing data.')
    return {
        name,
        expression,
        comparison,
        threshold,
        durationSeconds,
        ...(noData ? { noData: noData as PrometheusAlertNoData } : {}),
    }
}

export function parsePrometheusAlertStatus(input: unknown): PrometheusAlertStatus {
    const status = record(input)
    if (!status || !alertStates.has(status.state as PrometheusAlertState)) return initialPrometheusAlertStatus
    return {
        state: status.state as PrometheusAlertState,
        value: finiteOrNull(status.value),
        checkedAt: finiteOrNull(status.checkedAt),
        since: finiteOrNull(status.since),
        lastFiredAt: finiteOrNull(status.lastFiredAt),
    }
}

export type PrometheusAlertSample = { kind: 'value'; value: number } | { kind: 'no-data' | 'error' }

export function readPrometheusAlertSample(status: number, body: string): PrometheusAlertSample {
    if (status < 200 || status >= 300) return { kind: 'error' }
    let payload: Record<string, unknown> | undefined
    try {
        payload = record(JSON.parse(body))
    } catch {
        return { kind: 'error' }
    }
    const data = record(payload?.data)
    if (payload?.status !== 'success' || !Array.isArray(data?.result)) return { kind: 'error' }
    let sample: unknown
    if (data.resultType === 'scalar') {
        sample = data.result
    } else if (data.resultType === 'vector') {
        if (!data.result.length) return { kind: 'no-data' }
        if (data.result.length !== 1) return { kind: 'error' }
        sample = record(data.result[0])?.value
    } else {
        return { kind: 'error' }
    }
    if (!Array.isArray(sample) || typeof sample[1] !== 'string' || !sample[1].trim()) return { kind: 'error' }
    const value = Number(sample[1])
    return Number.isFinite(value) ? { kind: 'value', value } : { kind: 'no-data' }
}

export function evaluatePrometheusAlert(
    rule: PrometheusAlertRule,
    previous: PrometheusAlertStatus,
    sample: PrometheusAlertSample,
    now: number,
): PrometheusAlertStatus {
    const next = { ...initialPrometheusAlertStatus, checkedAt: now, lastFiredAt: previous.lastFiredAt }
    if (sample.kind !== 'value') return { ...next, state: sample.kind }
    const { value } = sample
    const breached = rule.comparison === 'above' ? value > rule.threshold : value < rule.threshold
    if (!breached) return { ...next, state: 'normal', value }
    const contiguous =
        previous.since !== null &&
        previous.since <= now &&
        previous.checkedAt !== null &&
        now >= previous.checkedAt &&
        now - previous.checkedAt <= prometheusAlertIntervalMs * 3 &&
        (previous.state === 'pending' || previous.state === 'firing')
    const since = contiguous ? previous.since! : now
    const firing = now - since >= rule.durationSeconds * 1000
    return {
        ...next,
        state: firing ? 'firing' : 'pending',
        value,
        since,
        lastFiredAt: firing && (!contiguous || previous.state !== 'firing') ? now : next.lastFiredAt,
    }
}
