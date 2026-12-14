import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { parseUsage, summarizeLog, summarizeStatus, summarizeUsage } from './run-summary.mjs'
import { validateRun } from './section-validation.mjs'

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
})

/**
 * Reads one file of a smoke run directory.
 *
 * @param {string} directory the smoke run output directory
 * @param {string} name the file name
 * @returns {string} the text without a byte order mark, or an empty string when the file does not exist
 */
function readRunFile(directory, name) {
    const path = join(directory, name)
    return existsSync(path)
        ? readFileSync(path, 'utf8')
              .replace(/^\uFEFF/, '')
              .trim()
        : ''
}

function parseLines(text) {
    return text
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line))
}

function describeRun(target) {
    const [label, directory] = target.includes('=') ? target.split('=', 2) : [target, target]
    const lines = parseLines(readRunFile(directory, 'local.jsonl'))
    return {
        label,
        version: readRunFile(directory, 'version.txt'),
        platform: readRunFile(directory, 'platform.txt'),
        localSamples: lines.filter((line) => line.sample !== undefined).length,
        sections: validateRun(lines),
        usage: summarizeUsage(parseUsage(readRunFile(directory, 'usage.tsv'))),
        log: summarizeLog(readRunFile(directory, 'local.err')),
        status: summarizeStatus(readRunFile(directory, 'status.json'), readRunFile(directory, 'status.exit') || '-1'),
    }
}

function formatStatuses(statuses) {
    return Object.entries(statuses)
        .map(([status, count]) => `${status} ${count}`)
        .join(', ')
}

function formatSources(sources) {
    const entries = Object.entries(sources).map(([name, statuses]) => `${name} ${Object.keys(statuses).join('/')}`)
    return entries.length > 0 ? entries.join(', ') : '-'
}

function formatVerdict(report) {
    if (report.unvalidated) {
        return 'no shared schema'
    }
    if (report.invalid > 0) {
        return `INVALID ${report.invalid}: ${report.issues.join('; ')}`
    }
    if (report.changed > 0) {
        return `differs ${report.changed}: ${report.changedExamples.join(', ')}`
    }
    return 'valid'
}

function formatMarkdown(run) {
    const rows = Object.entries(run.sections)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(
            ([name, report]) =>
                `| ${name} | ${report.samples} | ${formatStatuses(report.statuses)} | ${formatSources(report.sources)} | ${formatVerdict(report)} |`,
        )
    const usage = run.usage
    return [
        `### ${run.label}`,
        '',
        `${run.version}, ${run.platform}, ${run.localSamples} local samples`,
        '',
        '| section | lines | statuses | sources | verdict |',
        '| --- | --- | --- | --- | --- |',
        ...rows,
        '',
        usage
            ? `CPU ${usage.steadyCpuPercent.toFixed(2)} % steady, ${usage.wholeRunCpuPercent.toFixed(2)} % whole run, memory peak ${usage.peakResidentMiB.toFixed(1)} MiB (last ${usage.lastResidentMiB.toFixed(1)} MiB), ${usage.readings} readings over ${usage.observedSeconds} s`
            : 'No usage readings.',
        '',
        `Log: ${run.log.lines} lines, ${run.log.panics} panics, ${run.log.errorLines} error lines${run.log.examples.length ? `: ${run.log.examples.join(' | ')}` : ''}`,
        '',
        `status --json: exit ${run.status.exitCode}, state ${run.status.state}, stale ${run.status.stale}, location ${run.status.location}`,
        '',
    ].join('\n')
}

function runIsClean(run) {
    const sectionsValid = Object.values(run.sections).every((report) => report.invalid === 0)
    return sectionsValid && run.log.panics === 0
}

const runs = positionals.map(describeRun)
console.log(values.json ? JSON.stringify(runs, null, 2) : runs.map(formatMarkdown).join('\n'))
process.exitCode = runs.every(runIsClean) ? 0 : 1
