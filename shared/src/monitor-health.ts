import { z } from 'zod'

/**
 * Verdicts of one health check. `unavailable` is never a pass: it means the check could not run. `unsupported` means the
 * platform offers no source for the check at all (for example memory error counters on macOS): it is neither a pass nor a
 * missing check, and an older reader that does not know it reads it as `unavailable`.
 */
export const HEALTH_VERDICTS = ['ok', 'warning', 'critical', 'unavailable', 'unsupported'] as const

/** Checks of the `hardwareHealth` section. A check the agent adds later is carried as its own text id. */
export const HEALTH_CHECK_IDS = [
    'smart',
    'ssdWear',
    'battery',
    'memoryEcc',
    'machineChecks',
    'diskIoErrors',
    'thermalState',
    'fans',
    'stabilityFailure',
] as const

/** Name of the section the agent reports the health report in. */
export const HARDWARE_HEALTH_SECTION = 'hardwareHealth'

/** Longest reason text of a check, in characters. The agent cuts longer reasons. */
export const HEALTH_REASON_MAX_CHARS = 160

/** Most checks in one report. */
export const HEALTH_MAX_CHECKS = 16

/** Most items (drives, batteries, fans) in one check. */
export const HEALTH_MAX_ITEMS = 32

const HEALTH_NAME_MAX_CHARS = 64
const HEALTH_UNIT_MAX_CHARS = 16
const HEALTH_ID_MAX_CHARS = 32

/**
 * The one threshold table of the health report. The agent applies the same numbers (`client/src/hardware_health/thresholds.rs`),
 * the frontend and the alert rules read this table, and `shared/test/monitor-health.test.mjs` proves that the golden
 * payloads of the agent agree with it.
 *
 * Rules without a number: any SMART failure and any uncorrected ECC error is critical, corrected ECC errors that
 * rose within `eccWindowHours` are a warning, a machine check exception is critical and a corrected one a warning,
 * and a throttle counter that rose within `throttleWindowHours` is a warning.
 */
export const HEALTH_THRESHOLDS = {
    battery: { warnBelowPercent: 80, criticalBelowPercent: 60 },
    ssdWear: { warnAbovePercent: 80, criticalAbovePercent: 95 },
    diskIoErrors: { warnAtCount: 1, criticalAtCount: 25 },
    thermalState: { warnAtLevel: 2, criticalAtLevel: 3 },
    fanStoppedHot: { warnAtCelsius: 80, criticalAtCelsius: 90 },
    kernelPanics: { warnAtCount: 1, criticalAtCount: 3, windowDays: 30 },
    eccWindowHours: 24,
    throttleWindowHours: 24,
} as const

/** Metric key of the number of fans. The value 0 means the machine has no fan, a missing value means the agent cannot tell. */
export const FAN_COUNT_KEY = 'fan.count'

/** Group of the fan metrics: they belong to the Thermals group of the host overview. */
export const FAN_METRIC_GROUP = 'temperature'

/** Unit of the fan speed metrics. */
export const FAN_METRIC_UNIT = 'RPM'

/** The readings of one fan the agent reports. */
export const FAN_METRIC_FIELDS = ['rpm', 'min', 'max'] as const
export type FanMetricField = (typeof FAN_METRIC_FIELDS)[number]

/**
 * Builds the metric key of one fan reading.
 * @param index Zero based fan number.
 * @param field Reading of the fan: the speed, the minimum or the maximum.
 */
export function fanMetricKey(index: number, field: FanMetricField): string {
    return `fan.${index}.${field}`
}

const FAN_KEY_PATTERN = /^fan\.(\d+)\.(rpm|min|max)$/

/**
 * Reads the fan number and the field out of a metric key.
 * @param key Metric key.
 * @returns The fan number and the field, or `undefined` when the key is not a fan reading.
 */
export function parseFanMetricKey(key: string): { index: number; field: FanMetricField } | undefined {
    const match = FAN_KEY_PATTERN.exec(key)
    if (match === null) return undefined
    return { index: Number(match[1]), field: match[2] as FanMetricField }
}

/** Checks whose `critical` verdict feeds the alert rules (decision D5): a SMART failure, an uncorrected memory error and a stability failure. */
export const HEALTH_ALERTABLE_CHECK_IDS = ['smart', 'memoryEcc', 'stabilityFailure'] as const

export type HealthAlertableCheckId = (typeof HEALTH_ALERTABLE_CHECK_IDS)[number]

export const HealthVerdictSchema = z.enum(HEALTH_VERDICTS)
export type HealthVerdict = z.infer<typeof HealthVerdictSchema>

export type HealthCheckId = (typeof HEALTH_CHECK_IDS)[number]

/** A verdict the reader does not know reads as `unavailable`, never as `ok`. */
const verdict = HealthVerdictSchema.catch('unavailable')
const tolerant = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)
const text = (maxChars: number) => tolerant(z.string().max(maxChars))

/** One drive, battery or fan inside a check. */
export const HealthItemSchema = z.object({
    name: z.string().min(1).max(HEALTH_NAME_MAX_CHARS),
    verdict,
    reason: text(HEALTH_REASON_MAX_CHARS),
    value: tolerant(z.number().finite()),
    unit: text(HEALTH_UNIT_MAX_CHARS),
})
export type HealthItem = z.infer<typeof HealthItemSchema>

/** One check: its verdict, the reason, the measured value that decided it and the parts it covered. */
export const HealthCheckSchema = z.object({
    id: z.string().min(1).max(HEALTH_ID_MAX_CHARS),
    verdict,
    reason: text(HEALTH_REASON_MAX_CHARS),
    value: tolerant(z.number().finite()),
    unit: text(HEALTH_UNIT_MAX_CHARS),
    items: tolerant(z.array(HealthItemSchema).max(HEALTH_MAX_ITEMS)),
})
export type HealthCheck = z.infer<typeof HealthCheckSchema>

const count = tolerant(z.number().int().nonnegative().max(HEALTH_MAX_CHECKS))

/** How many checks ended in each verdict. */
export const HealthSummarySchema = z.object({
    ok: count,
    warning: count,
    critical: count,
    unavailable: count,
    unsupported: count,
})
export type HealthSummary = z.infer<typeof HealthSummarySchema>

/** Payload fields of the `hardwareHealth` section (slow tier, delivered on change). */
export const HardwareHealthSectionSchema = z.object({
    overall: tolerant(verdict),
    summary: tolerant(HealthSummarySchema),
    checks: tolerant(z.array(HealthCheckSchema).max(HEALTH_MAX_CHECKS)),
    observedAt: tolerant(z.iso.datetime({ offset: true })),
})
export type HardwareHealthSection = z.infer<typeof HardwareHealthSectionSchema>

const VERDICT_SEVERITY: Readonly<Record<HealthVerdict, number>> = {
    ok: 0,
    unsupported: 0,
    unavailable: 1,
    warning: 2,
    critical: 3,
}

/**
 * Verdict of a battery from its capacity against the design capacity.
 * @param healthPercent Full charge capacity as a percentage of the design capacity.
 */
export function batteryVerdict(healthPercent: number): HealthVerdict {
    const { warnBelowPercent, criticalBelowPercent } = HEALTH_THRESHOLDS.battery
    if (healthPercent < criticalBelowPercent) return 'critical'
    return healthPercent < warnBelowPercent ? 'warning' : 'ok'
}

/**
 * Verdict of an SSD from the percentage of its rated endurance that is used up.
 * @param usedPercent Percentage used as the drive reports it.
 */
export function ssdWearVerdict(usedPercent: number): HealthVerdict {
    const { warnAbovePercent, criticalAbovePercent } = HEALTH_THRESHOLDS.ssdWear
    if (usedPercent > criticalAbovePercent) return 'critical'
    return usedPercent > warnAbovePercent ? 'warning' : 'ok'
}

/**
 * Verdict of the SMART status of one drive.
 * @param passed Whether the drive's own health assessment passed.
 * @param mediaErrors Media and data integrity errors the drive logged, when it reports them.
 */
export function smartVerdict(passed: boolean, mediaErrors: number | undefined): HealthVerdict {
    if (!passed) return 'critical'
    return mediaErrors !== undefined && mediaErrors > 0 ? 'warning' : 'ok'
}

/**
 * Verdict of the memory error counters.
 * @param uncorrected Uncorrected errors since boot.
 * @param correctedRising Whether the corrected error count rose within the ECC window.
 */
export function eccVerdict(uncorrected: number, correctedRising: boolean): HealthVerdict {
    if (uncorrected > 0) return 'critical'
    return correctedRising ? 'warning' : 'ok'
}

/**
 * Verdict of the disk I/O errors found in the bounded log window.
 * @param count Matching log events.
 */
export function diskIoErrorVerdict(count: number): HealthVerdict {
    const { warnAtCount, criticalAtCount } = HEALTH_THRESHOLDS.diskIoErrors
    if (count >= criticalAtCount) return 'critical'
    return count >= warnAtCount ? 'warning' : 'ok'
}

/**
 * Verdict of the thermal pressure level, where 0 is nominal, 1 fair, 2 serious and 3 critical.
 * @param level Thermal level of the platform.
 */
export function thermalStateVerdict(level: number): HealthVerdict {
    const { warnAtLevel, criticalAtLevel } = HEALTH_THRESHOLDS.thermalState
    if (level >= criticalAtLevel) return 'critical'
    return level >= warnAtLevel ? 'warning' : 'ok'
}

/**
 * Verdict of the kernel panics the system recorded within `kernelPanics.windowDays` (the machine check row on macOS).
 * @param count Panics in the window.
 */
export function kernelPanicVerdict(count: number): HealthVerdict {
    const { warnAtCount, criticalAtCount } = HEALTH_THRESHOLDS.kernelPanics
    if (count >= criticalAtCount) return 'critical'
    return count >= warnAtCount ? 'warning' : 'ok'
}

/**
 * Verdict of a fan: a stopped fan is only a problem while the machine is hot.
 * @param rpm Current fan speed.
 * @param hottestCelsius Hottest temperature sensor, when one is readable.
 */
export function fanVerdict(rpm: number, hottestCelsius: number | undefined): HealthVerdict {
    if (rpm > 0 || hottestCelsius === undefined) return 'ok'
    const { warnAtCelsius, criticalAtCelsius } = HEALTH_THRESHOLDS.fanStoppedHot
    if (hottestCelsius >= criticalAtCelsius) return 'critical'
    return hottestCelsius >= warnAtCelsius ? 'warning' : 'ok'
}

/**
 * The most severe verdict of a list. An empty list is `unavailable`.
 * @param verdicts Verdicts to combine. `unavailable` ranks above `ok`, so a check that could not run never hides behind a pass.
 */
export function worstVerdict(verdicts: readonly HealthVerdict[]): HealthVerdict {
    if (verdicts.length === 0) return 'unavailable'
    return verdicts.reduce<HealthVerdict>(
        (worst, next) => (VERDICT_SEVERITY[next] > VERDICT_SEVERITY[worst] ? next : worst),
        'ok',
    )
}

/**
 * Counts the checks per verdict.
 * @param checks Checks of a report.
 */
export function summarizeChecks(checks: readonly Pick<HealthCheck, 'verdict'>[]): Required<HealthSummary> {
    const summary = { ok: 0, warning: 0, critical: 0, unavailable: 0, unsupported: 0 }
    for (const { verdict: result } of checks) summary[result] += 1
    return summary
}

/**
 * The overall verdict of a report: the worst verdict among the checks that ran. Checks that could not run or that the
 * platform does not support are counted in the summary but do not turn a healthy machine yellow. A report without any
 * check that ran is `unavailable`.
 * @param checks Checks of a report.
 */
export function overallVerdict(checks: readonly Pick<HealthCheck, 'verdict'>[]): HealthVerdict {
    const ran = checks.filter(({ verdict: result }) => result !== 'unavailable' && result !== 'unsupported')
    return ran.length === 0 ? 'unavailable' : worstVerdict(ran.map(({ verdict: result }) => result))
}

/**
 * The checks whose critical verdict should raise an alert (decision D5).
 * @param checks Checks of a report, plus any externally produced check such as a stability failure.
 */
export function alertableCriticalChecks(checks: readonly HealthCheck[]): HealthCheck[] {
    const alertable: readonly string[] = HEALTH_ALERTABLE_CHECK_IDS
    return checks.filter(({ id, verdict: result }) => result === 'critical' && alertable.includes(id))
}
