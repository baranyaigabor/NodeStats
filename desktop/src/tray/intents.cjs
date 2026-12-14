const nodeIdPattern = /^[a-z0-9_-]{1,128}$/i
const startedPattern = /^\d{1,24}$/
const workloadTargetPattern = /^workload[.](docker|kubernetes)[.][a-f0-9]{12,64}$/
const maxProcessId = 2_147_483_647

/**
 * Validates the node identifier of an intent.
 *
 * @param {unknown} value Untrusted identifier.
 * @returns {boolean} Whether it has the shape of a node identifier.
 */
function isNodeId(value) {
    return typeof value === 'string' && nodeIdPattern.test(value)
}

/**
 * Validates the `kill` intent fields.
 *
 * @param {any} raw Untrusted intent.
 * @returns {object | null} The sanitized intent, or `null` when a field is malformed.
 */
function killIntent(raw) {
    const validProcess =
        Number.isSafeInteger(raw.pid) &&
        raw.pid > 0 &&
        raw.pid <= maxProcessId &&
        typeof raw.started === 'string' &&
        startedPattern.test(raw.started)
    return isNodeId(raw.nodeId) && validProcess
        ? { kind: 'kill', nodeId: raw.nodeId, pid: raw.pid, started: raw.started }
        : null
}

/**
 * Validates the `restart` intent fields.
 *
 * @param {any} raw Untrusted intent.
 * @returns {object | null} The sanitized intent, or `null` when a field is malformed.
 */
function restartIntent(raw) {
    return isNodeId(raw.nodeId) && typeof raw.target === 'string' && workloadTargetPattern.test(raw.target)
        ? { kind: 'restart', nodeId: raw.nodeId, target: raw.target }
        : null
}

/**
 * Validates an action that the quick panel asks the workspace or the tray host to perform.
 *
 * Only the fields of the known kinds survive, so a compromised panel page cannot smuggle extra data to the
 * workspace renderer that executes the intent.
 *
 * @param {any} raw Untrusted message from the panel renderer.
 * @returns {object | null} A sanitized intent, or `null` when the message is not a valid intent.
 */
function normalizeIntent(raw) {
    switch (raw?.kind) {
        case 'details':
            return raw.nodeId === null || isNodeId(raw.nodeId) ? { kind: 'details', nodeId: raw.nodeId } : null
        case 'kill':
            return killIntent(raw)
        case 'restart':
            return restartIntent(raw)
        case 'pin':
            return isNodeId(raw.nodeId) && typeof raw.pinned === 'boolean'
                ? { kind: 'pin', nodeId: raw.nodeId, pinned: raw.pinned }
                : null
        case 'hud':
            return { kind: 'hud' }
        case 'snooze':
            if (raw.nodeId === undefined || raw.nodeId === null) return { kind: 'snooze' }
            return isNodeId(raw.nodeId) ? { kind: 'snooze', nodeId: raw.nodeId } : null
        default:
            return null
    }
}

module.exports = { normalizeIntent }
