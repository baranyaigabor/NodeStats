const KIBIBYTES_PER_MEBIBYTE = 1024
const STEADY_STATE_AFTER_SECONDS = 10
const MAX_LOG_EXAMPLES = 5
const PANIC_PATTERN = /panic/i
const ERROR_PATTERN = /error|failed/i

/**
 * Parses the usage table the smoke scripts write: elapsed seconds, CPU seconds and resident KiB per line.
 *
 * @param {string} table the tab separated usage table
 * @returns {Array<{elapsedSeconds: number, cpuSeconds: number, residentKib: number}>} the readings in order
 */
export function parseUsage(table) {
    return table
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '')
        .map((line) => {
            const [elapsedSeconds, cpuSeconds, residentKib] = line.split('\t').map(Number)
            return { elapsedSeconds, cpuSeconds, residentKib }
        })
}

function cpuPercent(first, last) {
    const seconds = last.elapsedSeconds - first.elapsedSeconds
    return seconds > 0 ? ((last.cpuSeconds - first.cpuSeconds) / seconds) * 100 : 0
}

/**
 * Condenses the usage readings of one run into the numbers of the report.
 *
 * @param {ReturnType<typeof parseUsage>} readings the readings in order
 * @returns {{readings: number, observedSeconds: number, wholeRunCpuPercent: number, steadyCpuPercent: number, peakResidentMiB: number, lastResidentMiB: number} | null} the summary, or `null` without readings
 */
export function summarizeUsage(readings) {
    if (readings.length === 0) {
        return null
    }
    const first = readings[0]
    const last = readings.at(-1)
    const steady = readings.find((reading) => reading.elapsedSeconds >= STEADY_STATE_AFTER_SECONDS) ?? first
    const peakKib = Math.max(...readings.map((reading) => reading.residentKib))
    return {
        readings: readings.length,
        observedSeconds: last.elapsedSeconds - first.elapsedSeconds,
        wholeRunCpuPercent: cpuPercent({ elapsedSeconds: 0, cpuSeconds: 0 }, last),
        steadyCpuPercent: cpuPercent(steady, last),
        peakResidentMiB: peakKib / KIBIBYTES_PER_MEBIBYTE,
        lastResidentMiB: last.residentKib / KIBIBYTES_PER_MEBIBYTE,
    }
}

/**
 * Summarizes the standard error log of a run.
 *
 * @param {string} text the log text
 * @returns {{lines: number, panics: number, errorLines: number, examples: string[]}} the counts and a few lines
 */
export function summarizeLog(text) {
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
    const problems = lines.filter((line) => ERROR_PATTERN.test(line) || PANIC_PATTERN.test(line))
    return {
        lines: lines.length,
        panics: lines.filter((line) => PANIC_PATTERN.test(line)).length,
        errorLines: problems.length,
        examples: [...new Set(problems)].slice(0, MAX_LOG_EXAMPLES),
    }
}

/**
 * Reads the output of `nodestats status --json` and its exit code.
 *
 * @param {string} json the printed document, possibly empty
 * @param {string} exitCode the recorded exit code of the command
 * @returns {{exitCode: number, state: string | null, stale: boolean | null, location: string | null}} the essentials
 */
export function summarizeStatus(json, exitCode) {
    const parsed = json.trim() === '' ? {} : JSON.parse(json)
    return {
        exitCode: Number(exitCode),
        state: parsed.state ?? null,
        stale: parsed.stale ?? null,
        location: parsed.location ?? null,
    }
}
