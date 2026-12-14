import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

const PLATFORMS = ['mac', 'debian', 'ubuntu', 'windows']
const FLEET_LABEL = 'flotta'

/**
 * Collects every test of a Playwright JSON report with the status of its last attempt.
 *
 * @param {object} suite A suite of the JSON report.
 * @param {string[]} path The titles of the enclosing suites.
 * @param {Map<string, string>} outcomes Receives the status by test key.
 * @returns {void}
 */
function collect(suite, path, outcomes) {
    const here = suite.title ? [...path, suite.title] : path
    for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
            const last = test.results.at(-1)
            const expected = test.expectedStatus === 'failed'
            const status = expected && last?.status === 'failed' ? 'defect' : (last?.status ?? 'skipped')
            outcomes.set(`${basename(here[0] ?? spec.file)}\t${spec.title}`, status)
        }
    }
    for (const child of suite.suites ?? []) collect(child, here, outcomes)
}

/**
 * Reads one or more Playwright JSON reports into a map of status by test. A later report overrides an earlier one
 * for the same test, so a flow that was run again separately replaces its first result.
 *
 * @param {string} files Comma separated paths of the JSON reports.
 * @returns {Map<string, string>} Status by `spec file<TAB>title`.
 */
function read(files) {
    const outcomes = new Map()
    for (const file of files.split(',')) {
        for (const suite of JSON.parse(readFileSync(file, 'utf8')).suites) collect(suite, [], outcomes)
    }
    return outcomes
}

/**
 * Names the platform a test title mentions.
 *
 * @param {string} title Title of the test.
 * @returns {string} The platform name or the label of fleet-wide tests.
 */
function platformOf(title) {
    return PLATFORMS.find((name) => title.toLowerCase().includes(name)) ?? FLEET_LABEL
}

/**
 * Prints a Markdown table of the tests with their status per browser.
 *
 * @param {Record<string, string>} reports Comma separated paths of the JSON reports by browser name.
 * @returns {string} The Markdown table.
 */
export function resultsTable(reports) {
    const browsers = Object.keys(reports)
    const outcomes = browsers.map((browser) => read(reports[browser]))
    const keys = [...new Set(outcomes.flatMap((map) => [...map.keys()]))].sort()
    const rows = keys.map((key) => {
        const [file, title] = key.split('\t')
        const cells = outcomes.map((map) => map.get(key) ?? '-')
        return `| ${file.replace('.fleet.mjs', '')} | ${platformOf(title)} | ${title} | ${cells.join(' | ')} |`
    })
    return [
        `| Folyamat | Platform | Teszt | ${browsers.join(' | ')} |`,
        `| --- | --- | --- | ${browsers.map(() => '---').join(' | ')} |`,
        ...rows,
    ].join('\n')
}

if (process.argv[1]?.endsWith('results-table.mjs')) {
    const reports = Object.fromEntries(process.argv.slice(2).map((arg) => arg.split('=')))
    console.log(resultsTable(reports))
}
