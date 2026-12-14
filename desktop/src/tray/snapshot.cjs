/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { hudDimensions, normalizeActiveAlerts, normalizePins } = require('../workspace-panel.cjs')
const { normalizeNotice } = require('./details.cjs')

const utilization = ['cpu', 'gpu', 'memory']
const extraUnits = { network: 'B/s', power: 'W', temperature: '°C', storage: '%', system: 's' }
const groups = [...utilization, ...Object.keys(extraUnits)]
const hudFontSizes = [11, 13, 16, 18]
const defaultHudFontSize = 13
const defaultAlertThreshold = 90
const minAlertThreshold = 50
const maxAlertThreshold = 100
const nodeIdPattern = /^[a-z0-9_-]{1,128}$/i
const maxNameLength = 160
const maxAccountLength = 128
const maxTimestampLength = 40
const minRefreshIntervalMs = 10
const maxRefreshIntervalMs = 60_000
const nodeStatuses = ['Live', 'Offline', 'Paired']
const localNodeId = 'this-machine'

/**
 * Clamps a numeric percentage to the closed range from zero to one hundred.
 *
 * @param {unknown} value Raw reading supplied by the renderer.
 * @returns {number | null} The clamped value, or `null` when the reading is not finite.
 */
function percentOrNull(value) {
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
}

/**
 * Keeps a timestamp only when it parses as a date.
 *
 * @param {unknown} value Raw timestamp supplied by the renderer.
 * @returns {string | null} The timestamp, or `null` when it is missing or malformed.
 */
function timestampOrNull(value) {
    return typeof value === 'string' && value.length <= maxTimestampLength && Number.isFinite(Date.parse(value))
        ? value
        : null
}

/**
 * Validates one node entry received from the renderer.
 *
 * @param {any} node Untrusted node object.
 * @returns {object[]} A one element list with the sanitized node, or an empty list when the node is invalid.
 */
function normalizeNode(node) {
    if (typeof node?.id !== 'string' || !nodeIdPattern.test(node.id) || typeof node.name !== 'string') return []
    const validInterval =
        Number.isInteger(node.refreshIntervalMs) &&
        node.refreshIntervalMs >= minRefreshIntervalMs &&
        node.refreshIntervalMs <= maxRefreshIntervalMs
    return [
        {
            id: node.id,
            name: node.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, maxNameLength),
            favorite: node.favorite === true,
            refreshIntervalMs: validInterval ? node.refreshIntervalMs : null,
            sampleAt: typeof node.sampleAt === 'string' ? node.sampleAt : null,
            lastSeen: timestampOrNull(node.lastSeen),
            status: nodeStatuses.includes(node.status) ? node.status : 'Offline',
            values: Object.fromEntries(utilization.map((key) => [key, percentOrNull(node.values?.[key])])),
            readings: Object.fromEntries(
                Object.entries(extraUnits).map(([key, unit]) => {
                    const reading = node.readings?.[key]
                    return [
                        key,
                        reading?.unit === unit && Number.isFinite(reading.value)
                            ? { value: reading.value, unit }
                            : null,
                    ]
                }),
            ),
        },
    ]
}

/**
 * Reads the load phase the renderer published.
 *
 * @param {any} [raw] Untrusted state object from the renderer.
 * @returns {'loading' | 'error' | 'ready'} The published phase, `ready` for anything unknown.
 */
function publishedPhase(raw) {
    return ['loading', 'error'].includes(raw?.phase) ? raw.phase : 'ready'
}

/**
 * Decides how far the shell can vouch for the state the renderer published.
 *
 * @param {{ signedIn?: boolean } | undefined} raw Untrusted state object from the renderer.
 * @param {string | null} verifiedAccount The account the shell verified, or `null` when it could not verify one.
 * @param {'verified' | 'stale' | 'signed-out'} status The status of the account session of the shell.
 * @returns {'current' | 'stale' | 'unverified'} `current` when nothing needs vouching or the account is verified,
 * `stale` while the account only stands on its grace period and `unverified` when the shell vouches for no account.
 */
function trayConnection(raw, verifiedAccount, status) {
    if (raw?.signedIn !== true) return 'current'
    if (verifiedAccount === null) return 'unverified'
    return status === 'stale' ? 'stale' : 'current'
}

/**
 * Validates and bounds the tray state published by the workspace renderer.
 *
 * @param {any} [raw] Untrusted state object from the renderer.
 * @param {'current' | 'stale' | 'unverified'} [connection] How far the shell vouches for the account of the state. A
 * `stale` connection keeps every node and marks the state as failed to refresh; an `unverified` one also drops the
 * remote nodes and the account, like a signed out state.
 * @returns {object} A sanitized snapshot. Signed-out snapshots only keep the local machine.
 */
function normalizeSnapshot(raw, connection = 'current') {
    const signedIn = raw?.signedIn === true && connection !== 'unverified'
    const nodes = Array.isArray(raw?.nodes) ? raw.nodes.flatMap(normalizeNode) : []
    return {
        hudSize:
            typeof raw?.hudSize === 'string' && Object.hasOwn(hudDimensions, raw.hudSize) ? raw.hudSize : 'Standard',
        hudFontSize: hudFontSizes.includes(raw?.hudFontSize) ? raw.hudFontSize : defaultHudFontSize,
        signedIn,
        account:
            connection !== 'unverified' && typeof raw?.account === 'string'
                ? raw.account.slice(0, maxAccountLength)
                : null,
        alerts: raw?.alerts && {
            offline: raw.alerts.offline === true,
            overload: raw.alerts.overload === true,
            threshold: Number.isFinite(raw.alerts.threshold)
                ? Math.max(minAlertThreshold, Math.min(maxAlertThreshold, raw.alerts.threshold))
                : defaultAlertThreshold,
        },
        phase: connection === 'current' ? publishedPhase(raw) : 'error',
        metrics: Array.isArray(raw?.metrics) ? [...new Set(raw.metrics.filter((group) => groups.includes(group)))] : [],
        nodes: signedIn ? nodes : nodes.filter(({ id }) => id === localNodeId),
        pins: normalizePins(raw?.pins),
        activeAlerts: signedIn ? normalizeActiveAlerts(raw?.activeAlerts) : [],
        snooze: { available: raw?.snooze?.available === true, notice: normalizeNotice(raw?.snooze?.notice) },
    }
}

module.exports = { normalizeSnapshot, trayConnection, localNodeId }
