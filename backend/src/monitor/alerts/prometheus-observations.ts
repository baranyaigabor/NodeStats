import { DEFAULT_PROMETHEUS_ALERT_NO_DATA, PROMETHEUS_ALERT_RULE_PREFIX } from '@fullstack-starter/shared'
import {
    prometheusAlertIntervalMs,
    type PrometheusAlert,
    type PrometheusAlertSample,
} from '@fullstack-starter/shared/prometheus-alerts'
import type { AlertTarget } from './alert-types.js'
import type { AlertObservation } from './state-machine.js'

const MILLISECONDS_PER_SECOND = 1000
const MISSED_CHECKS_BEFORE_RESTART = 3
const VALUE_DIGITS = 4

/**
 * Builds the rule key under which the shared alert engine tracks a Prometheus alert.
 * @param id Prometheus alert id.
 */
export function prometheusRuleKey(id: string): string {
    return PROMETHEUS_ALERT_RULE_PREFIX + id.toLowerCase()
}

function formatValue(value: number): string {
    return String(Number(value.toPrecision(VALUE_DIGITS)))
}

function observeSample(alert: PrometheusAlert, sample: PrometheusAlertSample, at: number): AlertObservation {
    if (sample.kind !== 'value') return { kind: 'unknown', at }
    const breached = alert.comparison === 'above' ? sample.value > alert.threshold : sample.value < alert.threshold
    const detail = `Value ${formatValue(sample.value)} is ${alert.comparison} ${formatValue(alert.threshold)}.`
    return { kind: breached ? 'breached' : 'healthy', at, value: sample.value, detail }
}

/**
 * Turns one Prometheus evaluation into an engine target. A query error and an empty result are both unknown data, so
 * the rule's no-data behavior decides what they mean.
 * @param alert Alert definition including its optional no-data behavior.
 * @param sample Result of the instant query.
 */
export function prometheusTarget(alert: PrometheusAlert, sample: PrometheusAlertSample): AlertTarget {
    return {
        rule: prometheusRuleKey(alert.id),
        nodeId: null,
        nodeName: '',
        ruleName: alert.name,
        params: {
            forDurationMs: alert.durationSeconds * MILLISECONDS_PER_SECOND,
            maxGapMs: prometheusAlertIntervalMs * MISSED_CHECKS_BEFORE_RESTART,
            noData: alert.noData ?? DEFAULT_PROMETHEUS_ALERT_NO_DATA,
        },
        observe: (_previous, now) => observeSample(alert, sample, now),
    }
}
