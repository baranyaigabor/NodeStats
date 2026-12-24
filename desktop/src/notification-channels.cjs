/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { randomUUID } = require('node:crypto')
const { mkdir, readFile, rename, unlink, writeFile } = require('node:fs/promises')
const { dirname } = require('node:path')
const { describeDestination, sendNotification, validateDestination } = require('./notification-providers.cjs')

const channels = ['discord', 'telegram', 'slack', 'email', 'ntfy', 'webhook']
const alertNodeId = /^[a-z0-9_-]{1,128}$/i
const alertRule = /^[a-z0-9:_.-]{1,160}$/i
const nodeUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const NODE_NAME_LIMIT = 128
const testMessage = { title: 'NodeStats test notification', body: 'This channel can receive NodeStats alerts.' }
const LIKELY_CAUSE_LIMIT = 300
const MARKDOWN_MARKERS = /[\\*_~`[\]|<@]/g

/** Control characters, C1 controls and bidirectional marks: each becomes a space in evidence text. */
function isControlCharacter(character) {
    const code = character.codePointAt(0)
    return (
        code <= 0x1f ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    )
}

/**
 * Default of the "Include likely cause" switch of a channel without a stored setting: email on, every other channel off
 * until the user turns it on. Channels saved before the switch existed read as off.
 * @param channel Channel identifier.
 */
function defaultIncludeLikelyCause(channel) {
    return channel === 'email'
}

function formatCompactBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let value = bytes
    let index = 0
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
    }
    return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

function formatEvidenceLinesFromData(evidence) {
    if (!evidence || typeof evidence !== 'object' || evidence.kind !== 'evidence') return []
    const top = Array.isArray(evidence.topProcesses) ? evidence.topProcesses.slice(0, 3) : []
    if (!top.length) return []
    const resource = evidence.resource
    const items = top
        .filter((entry) => entry && typeof entry.name === 'string' && entry.name.trim())
        .map((entry) => {
            const name = entry.name.trim()
            if (resource === 'memory') return `${name} ${formatCompactBytes(entry.memoryBytes)}`
            if (resource === 'disk') return `${name} ${formatCompactBytes(entry.diskBytes)}`
            if (resource === 'network') return `${name} ${formatCompactBytes(entry.networkBytes)}`
            const pct = Number.isFinite(entry.cpuPercent) ? Math.round(entry.cpuPercent) : 0
            return `${name} ${pct}%`
        })
    if (!items.length) return []
    const stale =
        Number.isFinite(evidence.staleAgeSeconds) && evidence.staleAgeSeconds > 0
            ? ` (${Math.max(1, Math.round(evidence.staleAgeSeconds / 60))} min earlier)`
            : ''
    return [`Top${stale}: ${items.join(', ')}`]
}

/**
 * Text lines of the likely cause that an alert carries as `evidenceLines` or `data.evidence`, made safe for every
 * provider. Returns an empty string when the channel switch is off, so no evidence text is sent.
 * @param {object} alert Alert with an optional `evidenceLines` array or `data.evidence` payload.
 * @param {boolean} includeLikelyCause Channel switch.
 */
function likelyCauseText(alert, includeLikelyCause) {
    if (!includeLikelyCause) return ''
    const rawLines = Array.isArray(alert.evidenceLines)
        ? alert.evidenceLines
        : formatEvidenceLinesFromData(alert.data?.evidence)
    if (!rawLines.length) return ''
    return rawLines
        .filter((line) => typeof line === 'string')
        .map((line) =>
            Array.from(line.replace(MARKDOWN_MARKERS, ' '), (character) =>
                isControlCharacter(character) ? ' ' : character,
            )
                .join('')
                .replace(/\s+/g, ' ')
                .trim(),
        )
        .filter(Boolean)
        .join('\n')
        .slice(0, LIKELY_CAUSE_LIMIT)
}

function alertBody(alert, includeLikelyCause) {
    return [alert.body, likelyCauseText(alert, includeLikelyCause)].filter(Boolean).join('\n')
}

/**
 * Copy of an alert without likely-cause evidence: `evidenceLines` and `data.evidence` never reach a provider. Other data
 * keys are kept.
 * @param {object} alert Alert as produced by the evaluator.
 */
function withoutEvidence(alert) {
    const copy = { ...alert }
    delete copy.evidenceLines
    if (copy.data && typeof copy.data === 'object' && !Array.isArray(copy.data)) {
        copy.data = { ...copy.data }
        delete copy.data.evidence
    }
    return copy
}

function summarize(alerts, includeLikelyCause) {
    if (alerts.length === 1) return { ...withoutEvidence(alerts[0]), body: alertBody(alerts[0], includeLikelyCause) }
    return {
        title: alerts.length + ' NodeStats alerts',
        body: [
            ...alerts
                .slice(0, 6)
                .map((alert) => alert.title + ' · ' + alertBody(alert, includeLikelyCause).slice(0, 170)),
            ...(alerts.length > 6 ? ['Open NodeStats for the full list.'] : []),
        ].join('\n'),
    }
}

function nodeReference(alert) {
    const id = [alert.id, ...(alert.aliasIds ?? [])].find((candidate) => nodeUuid.test(candidate))
    if (!id) return null
    return { id: id.toLowerCase(), name: typeof alert.name === 'string' ? alert.name.slice(0, NODE_NAME_LIMIT) : '' }
}

/**
 * Builds the structured details of one delivery that ntfy and webhook receivers use. A single alert keeps its rule,
 * node and time, a batch is reported as one event without a rule or node.
 * @param {object[]} alerts Alerts delivered together, at least one.
 * @param {boolean} test Whether the delivery is the test button.
 */
function deliveryMeta(alerts, test) {
    const [first] = alerts
    const single = alerts.length === 1
    const resolvedOnly = alerts.every((alert) => alert.status === 'resolved')
    return {
        kind: test ? 'test' : resolvedOnly ? 'alert.resolved' : 'alert.firing',
        id: randomUUID(),
        at: single && Number.isFinite(first.at) ? first.at : Date.now(),
        rule: single && typeof first.rule === 'string' && alertRule.test(first.rule) ? first.rule : null,
        node: single && !test ? nodeReference(first) : null,
    }
}

function createNotificationChannels({ fileFor, encrypt, decrypt, send = sendNotification, onStatus = () => {} }) {
    const saves = new Map()
    const deliveries = new Map()
    const errors = new Map()
    const testTimes = new Map()

    async function read(scope) {
        try {
            const file = await readFile(fileFor(scope))
            const config = JSON.parse(await decrypt(file))
            if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error()
            return config
        } catch (error) {
            if (error.code === 'ENOENT') return {}
            // eslint-disable-next-line preserve-caught-error -- Decryption errors must stay out of renderer IPC.
            throw new Error('Could not read notification channels. Check your system keychain.')
        }
    }

    async function write(scope, configuration) {
        const file = fileFor(scope)
        const temporary = file + '.' + randomUUID()
        try {
            const encrypted = await encrypt(JSON.stringify(configuration))
            await mkdir(dirname(file), { recursive: true, mode: 0o700 })
            await writeFile(temporary, encrypted, { mode: 0o600 })
            await rename(temporary, file)
        } catch {
            throw new Error('Could not save notification channels. Check your system keychain.')
        } finally {
            await unlink(temporary).catch(() => undefined)
        }
    }

    function key(scope, channel) {
        return JSON.stringify([scope, channel])
    }

    function setError(scope, channel, lastError) {
        const id = key(scope, channel)
        if (errors.get(id) === lastError) return
        if (lastError) errors.set(id, lastError)
        else errors.delete(id)
        onStatus({ account: scope, channel, lastError })
    }

    function status(scope, channel, config) {
        const lastError = errors.get(key(scope, channel))
        const destination = config && describeDestination(channel, config.destination)
        return {
            configured: Boolean(config),
            enabled: config?.enabled === true,
            excludedNodeIds: config?.excludedNodeIds ?? [],
            includeLikelyCause: config ? config.includeLikelyCause === true : defaultIncludeLikelyCause(channel),
            ...(destination && { destination }),
            ...(lastError && { lastError }),
        }
    }

    function checkChannel(channel) {
        if (!channels.includes(channel)) throw new Error('Unknown notification channel.')
    }

    async function get(scope) {
        const config = await read(scope)
        return Object.fromEntries(channels.map((channel) => [channel, status(scope, channel, config[channel])]))
    }

    async function save(scope, channel, input) {
        checkChannel(channel)
        if (typeof input?.enabled !== 'boolean') throw new Error('Invalid notification channel settings.')
        if (input.includeLikelyCause !== undefined && typeof input.includeLikelyCause !== 'boolean')
            throw new Error('Invalid notification channel settings.')
        const exclusions = input.excludedNodeIds
        if (
            exclusions !== undefined &&
            (!Array.isArray(exclusions) ||
                exclusions.length > 10_000 ||
                !exclusions.every((id) => typeof id === 'string' && alertNodeId.test(id)))
        ) {
            throw new Error('Invalid notification node selection.')
        }
        const operation = (saves.get(scope) ?? Promise.resolve())
            .catch(() => undefined)
            .then(async () => {
                const config = await read(scope)
                const previous = config[channel]
                const destination =
                    input.destination === undefined
                        ? previous?.destination
                        : input.destination !== null
                          ? validateDestination(channel, input.destination)
                          : undefined
                if (input.enabled && !destination) throw new Error('Save a destination before enabling this channel.')
                if (destination) {
                    const storedSwitch = previous
                        ? previous.includeLikelyCause === true
                        : defaultIncludeLikelyCause(channel)
                    config[channel] = {
                        enabled: input.enabled,
                        destination,
                        excludedNodeIds:
                            exclusions === undefined ? (previous?.excludedNodeIds ?? []) : [...new Set(exclusions)],
                        includeLikelyCause:
                            typeof input.includeLikelyCause === 'boolean' ? input.includeLikelyCause : storedSwitch,
                        revision:
                            input.destination === undefined && input.enabled === previous?.enabled
                                ? previous.revision
                                : randomUUID(),
                    }
                } else {
                    delete config[channel]
                }
                await write(scope, config)
                const queue = deliveries.get(key(scope, channel))
                if (queue && previous?.revision !== config[channel]?.revision) queue.updated = true
                setError(scope, channel, undefined)
                return status(scope, channel, config[channel])
            })
        saves.set(scope, operation)
        try {
            return await operation
        } finally {
            if (saves.get(scope) === operation) saves.delete(scope)
        }
    }

    async function enqueue(scope, channel, revision, alerts, test = false) {
        const id = key(scope, channel)
        const queue = deliveries.get(id) ?? { pending: 0, tail: Promise.resolve(), updated: false }
        if (queue.pending >= 8) {
            setError(scope, channel, 'The notification channel is busy.')
            throw new Error('The notification channel is busy.')
        }

        queue.pending++
        deliveries.set(id, queue)
        const operation = queue.tail.then(async () => {
            const config = (await read(scope))[channel]
            if (!config || config.revision !== revision || (!test && !config.enabled)) {
                if (test) throw new Error('The saved destination changed. Try the test again.')
                return
            }
            const exclusions = new Set(config.excludedNodeIds)
            const selected = test
                ? alerts
                : alerts.filter(
                      ({ id, aliasIds }) => !exclusions.has(id) && !aliasIds?.some((alias) => exclusions.has(alias)),
                  )
            if (!selected.length) return
            queue.updated = false
            let lastError
            try {
                await send(channel, config.destination, summarize(selected, config.includeLikelyCause === true), {
                    meta: deliveryMeta(selected, test),
                })
            } catch {
                lastError = 'Delivery failed. Check this channel’s settings and try again.'
            }
            if (!test && !queue.updated) setError(scope, channel, lastError)
            if (lastError) throw new Error(lastError)
        })
        queue.tail = operation.catch(() => undefined)
        try {
            await operation
        } finally {
            if (--queue.pending === 0) deliveries.delete(id)
        }
    }

    async function test(scope, channel) {
        checkChannel(channel)
        const id = key(scope, channel)
        const now = Date.now()
        if (now - (testTimes.get(id) ?? -Infinity) < 4000) throw new Error('Wait a few seconds before testing again.')
        testTimes.set(id, now)
        const config = (await read(scope))[channel]
        if (!config) throw new Error('Save a destination before sending a test.')
        await enqueue(scope, channel, config.revision, [testMessage], true)
    }

    async function publish(scope, alerts) {
        if (!alerts.length) return
        const config = await read(scope)
        const enabled = channels.filter((channel) => config[channel]?.enabled)
        if (!enabled.length) return
        await Promise.allSettled(enabled.map((channel) => enqueue(scope, channel, config[channel].revision, alerts)))
    }

    return { get, save, test, publish }
}

module.exports = { createNotificationChannels }
