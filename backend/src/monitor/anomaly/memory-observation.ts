import type { AlertState, MemoryGrowthAlertData, MemoryGrowthConfig, MemorySubject } from '@fullstack-starter/shared'
import type { AlertObservation } from '../alerts/state-machine.js'
import type { FitParameters, GrowthFit, InsufficientReason, MemoryAssessment } from './memory-fit.js'
import type { MemoryHistoryPolicy } from './memory-history-policy.js'

const MS_PER_HOUR = 3_600_000
const MS_PER_MINUTE = 60_000
const MS_PER_SECOND = 1000
const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const
const BYTES_PER_UNIT = 1024
const PERCENT = 100

/** Share of the growth threshold that keeps a firing incident open, so a rate near the limit does not flap. */
export const GROWTH_HOLD_FACTOR = 0.8

/** Points of fit quality below the threshold that keep a firing incident open. */
export const R_SQUARED_HOLD_MARGIN = 0.05

/** How often the detector evaluates an account. */
export const MEMORY_EVALUATION_INTERVAL_MS = 5 * MS_PER_MINUTE

/** Evaluations that may be missed before a pending window restarts. */
export const MISSED_EVALUATIONS_ALLOWED = 2

const insufficientDetails: Record<InsufficientReason, string> = {
    'no-data': 'No memory history in the window.',
    stale: 'The memory history is stale.',
    gap: 'The memory history has a gap that is too long to fit.',
    samples: 'Not enough samples in the window yet.',
    coverage: 'The window is not covered by enough samples yet.',
}

/**
 * Formats a byte count with binary units.
 * @param bytes Non-negative number of bytes, or a signed rate.
 */
export function formatBytes(bytes: number): string {
    const sign = bytes < 0 ? '-' : ''
    let value = Math.abs(bytes)
    let unit = 0
    while (value >= BYTES_PER_UNIT && unit < BYTE_UNITS.length - 1) {
        value /= BYTES_PER_UNIT
        unit++
    }
    return sign + (unit === 0 ? String(Math.round(value)) : value.toFixed(1)) + ' ' + BYTE_UNITS[unit]
}

/**
 * Converts the account rule into the regression settings.
 * @param config Rule settings of the account.
 * @param policy Storage limits that define the sample spacing.
 */
export function fitParameters(
    config: Pick<
        MemoryGrowthConfig,
        'windowHours' | 'minRSquared' | 'minGrowthBytesPerHour' | 'minSamples' | 'minCoverage'
    >,
    policy: Pick<MemoryHistoryPolicy, 'sampleIntervalMs'>,
): FitParameters {
    return {
        windowMs: config.windowHours * MS_PER_HOUR,
        minRSquared: config.minRSquared,
        minGrowthBytesPerHour: config.minGrowthBytesPerHour,
        minSamples: config.minSamples,
        minCoverage: config.minCoverage,
        sampleIntervalMs: policy.sampleIntervalMs,
    }
}

/**
 * Describes a fit for people: growth, window, fit quality, sample count and coverage.
 * @param name Display name of the workload or process.
 * @param fit Fit to describe.
 */
export function describeFit(name: string, fit: GrowthFit): string {
    const hours = Math.round(fit.windowMs / MS_PER_HOUR)
    return (
        `${name} memory grows ${formatBytes(fit.growthBytesPerHour)}/h over ${hours} h ` +
        `(R² ${fit.rSquared.toFixed(2)}, ${fit.samples} samples, ${Math.round(fit.coverage * PERCENT)}% coverage).`
    )
}

/**
 * Builds the structured facts that travel with a memory growth event.
 * @param subject Workload or process the fit belongs to.
 * @param fit Fit over the window.
 */
export function alertData(subject: MemorySubject, fit: GrowthFit): MemoryGrowthAlertData {
    return {
        kind: 'memory_growth',
        subject,
        growthBytesPerHour: fit.growthBytesPerHour,
        windowSeconds: Math.round(fit.windowMs / MS_PER_SECOND),
        rSquared: fit.rSquared,
        samples: fit.samples,
        coverage: fit.coverage,
    }
}

function insideHoldBand(fit: GrowthFit, parameters: FitParameters): boolean {
    return (
        fit.growthBytesPerHour >= parameters.minGrowthBytesPerHour * GROWTH_HOLD_FACTOR &&
        fit.rSquared >= parameters.minRSquared - R_SQUARED_HOLD_MARGIN
    )
}

/**
 * Turns a verdict into the observation the alert state machine advances with.
 * A restart or scaling event is healthy because the instance that grew is gone, while missing data is unknown so the
 * no-data policy of the rule decides.
 * @param assessment Verdict of the series.
 * @param subject Workload or process of the series.
 * @param parameters Regression settings, used for the hold band.
 * @param previous State of the incident before this evaluation.
 * @param now Epoch milliseconds of the evaluation.
 */
export function observeMemoryGrowth(
    assessment: MemoryAssessment,
    subject: MemorySubject,
    parameters: FitParameters,
    previous: AlertState,
    now: number,
): AlertObservation {
    switch (assessment.status) {
        case 'growing':
            return {
                kind: 'breached',
                at: now,
                value: assessment.fit.growthBytesPerHour,
                detail: describeFit(subject.name, assessment.fit),
                data: alertData(subject, assessment.fit),
            }
        case 'steady': {
            const holding = previous === 'firing' && insideHoldBand(assessment.fit, parameters)
            return {
                kind: holding ? 'hold' : 'healthy',
                at: now,
                value: assessment.fit.growthBytesPerHour,
                detail: `${subject.name} memory is not growing (${formatBytes(assessment.fit.growthBytesPerHour)}/h).`,
                data: alertData(subject, assessment.fit),
            }
        }
        case 'restarted':
            return { kind: 'healthy', at: now, detail: `${subject.name} restarted or was scaled. A new window starts.` }
        case 'insufficient':
            return { kind: 'unknown', at: now, detail: insufficientDetails[assessment.reason] }
        default: {
            const unreachable: never = assessment
            return unreachable
        }
    }
}
