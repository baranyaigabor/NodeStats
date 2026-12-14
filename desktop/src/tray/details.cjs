/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { detailProcessLimit, detailWorkloadLimit } = require('../workspace-panel.cjs')

const nodeIdPattern = /^[a-z0-9_-]{1,128}$/i
const startedPattern = /^\d{1,24}$/
const workloadIdPattern = /^workload[.](docker|kubernetes)[.][a-f0-9]{12,64}$/
const statuses = ['ready', 'offline', 'unavailable']
const tones = ['info', 'error']
const maxProcessId = 2_147_483_647
const maxNameLength = 120
const maxTextLength = 200
const maxWorkloadCount = 100_000

/**
 * Removes control and format characters and bounds the length of renderer supplied text.
 *
 * @param {unknown} value Untrusted text.
 * @param {number} limit Maximum length.
 * @returns {string} The cleaned text, empty when the value is not a string.
 */
function cleanText(value, limit) {
    return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, limit) : ''
}

/**
 * @param {unknown} value Untrusted number.
 * @returns {number | null} The number, or `null` when it is not finite.
 */
function finiteOrNull(value) {
    return Number.isFinite(value) ? value : null
}

/**
 * Validates one process row.
 *
 * @param {any} process Untrusted process.
 * @returns {object[]} A one element list with the sanitized row, or an empty list when the row is invalid.
 */
function normalizeProcess(process) {
    const valid =
        Number.isSafeInteger(process?.pid) &&
        process.pid > 0 &&
        process.pid <= maxProcessId &&
        typeof process.started === 'string' &&
        startedPattern.test(process.started) &&
        Number.isFinite(process.cpu) &&
        process.cpu >= 0 &&
        Number.isFinite(process.memory) &&
        process.memory >= 0
    if (!valid) return []
    return [
        {
            pid: process.pid,
            started: process.started,
            name: cleanText(process.name, maxNameLength) || 'Process',
            cpu: process.cpu,
            memory: process.memory,
            canQuit: process.canQuit === true,
        },
    ]
}

/**
 * @param {unknown} list Untrusted process list.
 * @returns {object[]} At most {@link detailProcessLimit} valid rows.
 */
function normalizeProcesses(list) {
    return Array.isArray(list) ? list.flatMap(normalizeProcess).slice(0, detailProcessLimit) : []
}

/**
 * Validates the process section.
 *
 * @param {any} section Untrusted section.
 * @returns {object | undefined} The sanitized section, or `undefined` when it is absent.
 */
function normalizeProcessSection(section) {
    if (!section || typeof section !== 'object') return undefined
    return {
        byCpu: normalizeProcesses(section.byCpu),
        byMemory: normalizeProcesses(section.byMemory),
        reason: cleanText(section.reason, maxTextLength) || undefined,
    }
}

/**
 * Validates the workload section.
 *
 * @param {any} section Untrusted section.
 * @returns {object | undefined} The sanitized section, or `undefined` when it is absent.
 */
function normalizeWorkloadSection(section) {
    if (!section || typeof section !== 'object') return undefined
    const failed = Array.isArray(section.failed) ? section.failed : []
    const count = (value) => (Number.isSafeInteger(value) ? Math.max(0, Math.min(maxWorkloadCount, value)) : 0)
    return {
        total: count(section.total),
        running: count(section.running),
        failed: failed
            .filter((item) => typeof item?.id === 'string' && workloadIdPattern.test(item.id))
            .slice(0, detailWorkloadLimit)
            .map((item) => ({
                id: item.id,
                name: cleanText(item.name, maxNameLength) || 'Workload',
                canRestart: item.canRestart === true,
            })),
        reason: cleanText(section.reason, maxTextLength) || undefined,
    }
}

/**
 * Validates a notice shown in the panel after an action.
 *
 * @param {any} raw Untrusted notice.
 * @returns {{ tone: string, text: string } | undefined} The sanitized notice, or `undefined` when it is empty or invalid.
 */
function normalizeNotice(raw) {
    const text = cleanText(raw?.text, maxTextLength)
    return tones.includes(raw?.tone) && text ? { tone: raw.tone, text } : undefined
}

/**
 * Validates the details of an opened card published by the workspace renderer.
 *
 * @param {any} raw Untrusted details.
 * @returns {object | null} Sanitized details, or `null` when the node or status is invalid.
 */
function normalizeDetails(raw) {
    if (typeof raw?.nodeId !== 'string' || !nodeIdPattern.test(raw.nodeId) || !statuses.includes(raw.status)) {
        return null
    }
    return {
        nodeId: raw.nodeId,
        status: raw.status,
        message: cleanText(raw.message, maxTextLength) || undefined,
        processes: normalizeProcessSection(raw.processes),
        workloads: normalizeWorkloadSection(raw.workloads),
        temperature: finiteOrNull(raw.temperature),
        download: finiteOrNull(raw.download),
        upload: finiteOrNull(raw.upload),
        busy: raw.busy === true,
        notice: normalizeNotice(raw.notice),
    }
}

module.exports = { normalizeDetails, normalizeNotice }
