import {
    type BenchmarkMismatch,
    type BenchmarkStabilityReport,
    type BenchmarkVerification,
} from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'
import { sourceLabel } from './stress-report-model'

/** How a verification ended. */
export type VerificationOutcome = 'failed' | 'passed' | 'passedStopped'

/** One line of a breakdown: a worker, a pattern or the disk, with the number of wrong results found there. */
export type BreakdownRow = { key: string; label: string; mismatches: number }

/** What the verification found in one of the three tested parts of the machine. */
export type VerifiedPart = {
    case: BenchmarkMismatch['case']
    label: string
    mismatches: number
    detail: string
    rows: BreakdownRow[]
}

/** The view of a verification: the outcome, the counts and the locations of the errors. */
export type VerificationView = {
    outcome: VerificationOutcome
    outcomeLabel: string
    totalMismatches: number
    parts: VerifiedPart[]
    locations: { key: string; text: string }[]
    omitted: number
}

/** The view of a stability report. */
export type StabilityView = VerificationView & {
    verdict: string
    facts: string[]
    notes: string[]
}

/** The words that say the memory check covers only part of the RAM. */
export const MEMORY_SCOPE_NOTE =
    'Only the memory the operating system gave to the app was tested, not all installed RAM. Use memtest86 for a full memory test.'

const PINNING_NOTES: Record<BenchmarkStabilityReport['pinning'], string> = {
    pinned: 'Every worker ran on its own core, so a worker number names a core.',
    partial: 'Only some workers could be pinned to a core, so a worker number may not name a physical core.',
    unsupported:
        'This system does not allow pinning workers to cores (macOS never does), so a worker number does not name a physical core.',
}

const OUTCOME_LABELS: Record<VerificationOutcome, string> = {
    failed: 'Failed',
    passed: 'Passed',
    passedStopped: 'No wrong result before the run stopped early',
}

/**
 * Describes where a wrong result was found, down to the worker, the pattern and the offset.
 * @param mismatch The recorded mismatch.
 */
export function mismatchLocation(mismatch: BenchmarkMismatch): string {
    const where: string[] = [sourceLabel(mismatch.case)]
    if (mismatch.worker !== undefined) where.push(`worker ${mismatch.worker}`)
    if (mismatch.pattern) where.push(`pattern ${mismatch.pattern}`)
    if (mismatch.offset !== undefined) where.push(`offset ${mismatch.offset.toLocaleString('en-US')}`)
    return `${where.join(', ')}: expected ${mismatch.expected}, found ${mismatch.actual}`
}

function countBy(
    mismatches: readonly BenchmarkMismatch[],
    caseName: BenchmarkMismatch['case'],
    key: (mismatch: BenchmarkMismatch) => string | undefined,
    label: (key: string) => string,
): BreakdownRow[] {
    const counts = new Map<string, number>()
    for (const mismatch of mismatches) {
        const name = mismatch.case === caseName ? key(mismatch) : undefined
        if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return [...counts.entries()].map(([name, mismatches]) => ({
        key: `${caseName}:${name}`,
        label: label(name),
        mismatches,
    }))
}

function rowsOf(verification: BenchmarkVerification, caseName: BenchmarkMismatch['case']): BreakdownRow[] {
    const { recorded } = verification
    switch (caseName) {
        case 'cpu':
            return countBy(
                recorded,
                'cpu',
                (mismatch) => (mismatch.worker === undefined ? undefined : String(mismatch.worker)),
                (name) => `CPU worker ${name}`,
            ).sort((left, right) => left.label.localeCompare(right.label, 'en', { numeric: true }))
        case 'memory':
            return countBy(
                recorded,
                'memory',
                (mismatch) => mismatch.pattern,
                (name) => `Memory pattern ${name}`,
            )
        case 'disk':
            return countBy(
                recorded,
                'disk',
                () => 'disk',
                () => 'Disk',
            )
        default: {
            const unreachable: never = caseName
            return unreachable
        }
    }
}

function outcomeOf(verification: BenchmarkVerification, stopped: boolean): VerificationOutcome {
    if (!verification.passed) return 'failed'
    return stopped ? 'passedStopped' : 'passed'
}

function partDetail(
    caseName: BenchmarkMismatch['case'],
    mismatches: number,
    report: BenchmarkStabilityReport | undefined,
): string {
    const clean = mismatches === 0
    switch (caseName) {
        case 'cpu':
            return report
                ? `${report.cpuWorkers} ${report.cpuWorkers === 1 ? 'worker' : 'workers'}, ${clean ? 'every checksum matched' : 'a checksum differed'}`
                : clean
                  ? 'Every checksum matched'
                  : 'A checksum differed'
        case 'memory': {
            const passes = report?.patterns.map((entry) => `${entry.pattern} ${entry.passes}×`).join(', ')
            const size = report ? `${formatBytes(report.memoryBytes)} tested` : null
            return [size, passes, clean ? 'no bit differed' : 'a bit differed'].filter(Boolean).join(', ')
        }
        case 'disk':
            return report
                ? `${formatBytes(report.diskBytes)} written and read back, ${clean ? 'every block matched' : 'a block differed'}`
                : clean
                  ? 'Every block matched'
                  : 'A block differed'
        default: {
            const unreachable: never = caseName
            return unreachable
        }
    }
}

/**
 * The view of a verification: pass or fail, the number of wrong results per tested part and the recorded
 * locations. The report keeps only the first locations, so the rows count those and the view says how many
 * further ones exist.
 * @param verification The verification of a stability run or of a stress run that verified its results.
 * @param stopped Whether the run ended before its planned load phase.
 * @param report The stability part of a report, which adds what each part tested.
 */
export function verificationView(
    verification: BenchmarkVerification,
    stopped: boolean,
    report?: BenchmarkStabilityReport,
): VerificationView {
    const outcome = outcomeOf(verification, stopped)
    return {
        outcome,
        outcomeLabel: OUTCOME_LABELS[outcome],
        totalMismatches: verification.totalMismatches,
        parts: verification.cases.map((entry) => ({
            case: entry.case,
            label: sourceLabel(entry.case),
            mismatches: entry.mismatches,
            detail: partDetail(entry.case, entry.mismatches, report),
            rows: rowsOf(verification, entry.case),
        })),
        locations: verification.recorded.map((mismatch, index) => ({
            key: `${index}:${mismatch.case}:${mismatch.worker ?? ''}:${mismatch.offset ?? ''}`,
            text: mismatchLocation(mismatch),
        })),
        omitted: Math.max(0, verification.totalMismatches - verification.recorded.length),
    }
}

/**
 * The facts a stability run states about itself, one line each.
 * @param report The stability part of a report.
 */
export function stabilityFacts(report: BenchmarkStabilityReport): string[] {
    const facts = [
        `${report.cpuWorkers} CPU ${report.cpuWorkers === 1 ? 'worker' : 'workers'}`,
        `${formatBytes(report.memoryBytes)} of memory tested`,
        `${formatBytes(report.diskBytes)} disk file`,
    ]
    if (report.peakCelsius !== undefined) facts.push(`peak temperature ${Number(report.peakCelsius.toFixed(1))} °C`)
    return facts
}

/**
 * The view of the stability part of a report, with the notes that limit what the result means: the memory scope
 * and whether the workers were pinned to cores.
 * @param report The stability part of a report.
 */
export function stabilityView(report: BenchmarkStabilityReport): StabilityView {
    const view = verificationView(report.verification, report.stopReason !== undefined, report)
    return {
        ...view,
        verdict: report.verdict,
        facts: stabilityFacts(report),
        notes: [MEMORY_SCOPE_NOTE, PINNING_NOTES[report.pinning]],
    }
}
