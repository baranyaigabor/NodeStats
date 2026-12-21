/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { randomUUID } = require('node:crypto')

const approvalWindowMs = 900_000
const maxItems = 64
const maxIdLength = 820
const maxTextLength = 300
const maxListedItems = 12
const maxFailureCodeLength = 64
const maxFailureMessageLength = 400
const sizeUnits = ['B', 'KB', 'MB', 'GB', 'TB']
const riskLevels = ['safe', 'low', 'medium', 'high', 'protected']
const maxRiskReasons = 3
const maxRiskReasonLength = 200

/**
 * Formats a byte count for the confirmation dialog.
 *
 * @param {number} bytes The size in bytes.
 * @returns {string} The size with a binary unit.
 */
function formatBytes(bytes) {
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < sizeUnits.length - 1) {
        value /= 1024
        unit += 1
    }
    return `${unit === 0 ? value : value.toFixed(1)} ${sizeUnits[unit]}`
}

/**
 * Turns one reason of the renderer into plain text for the dialog. Text that is not a string, is longer than the limit
 * or is empty is dropped; control characters become spaces.
 *
 * @param {unknown} value The reason as the renderer sends it.
 * @returns {string | null} The text, or `null` when it is not usable.
 */
function plainReason(value) {
    if (typeof value !== 'string' || value.length > maxRiskReasonLength) return null
    const text = [...value]
        .map((character) => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? ' ' : character))
        .join('')
        .trim()
    return text.length > 0 ? text : null
}

/**
 * Reads the risk the renderer shows for the objects of an approval. It is display data and can only add warnings:
 * an entry is kept only when its id is one of the approved objects, its level is a known level and its reasons are
 * text. At most 64 entries are read, at most three reasons are kept per object, and everything else is dropped.
 *
 * @param {unknown} value The risks as the renderer sends them, or nothing.
 * @param {{ id: string }[]} items The objects the approved dry run would remove.
 * @returns {{ id: string, level: string, reasons: string[] }[]} The valid risks, or none.
 */
function parseRisks(value, items) {
    if (!Array.isArray(value)) return []
    const approved = new Set(items.map(({ id }) => id))
    const seen = new Set()
    const risks = []
    for (const entry of value.slice(0, maxItems)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const { id, level, reasons } = entry
        if (typeof id !== 'string' || !approved.has(id) || seen.has(id)) continue
        if (!riskLevels.includes(level) || !Array.isArray(reasons)) continue
        seen.add(id)
        const texts = reasons
            .slice(0, maxRiskReasons)
            .map(plainReason)
            .filter((text) => text !== null)
        risks.push({ id, level, reasons: texts })
    }
    return risks
}

/**
 * Reads the objects the user selected: each one by its id and the runtime object the user saw.
 *
 * @param {unknown} refs The selection as the renderer sends it.
 * @returns {{ id: string, instance: string }[]} The validated selection.
 * @throws {Error} When the selection is not a bounded list of distinct objects.
 */
function parseSelection(refs) {
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > maxItems) throw new Error('Invalid cleanup selection')
    const seen = new Set()
    return refs.map((ref) => {
        const keys = ref && typeof ref === 'object' ? Object.keys(ref) : []
        if (
            keys.length !== 2 ||
            typeof ref.id !== 'string' ||
            typeof ref.instance !== 'string' ||
            ref.id.length < 1 ||
            ref.id.length > maxIdLength ||
            ref.instance.length < 1 ||
            ref.instance.length > maxTextLength ||
            seen.has(ref.id)
        )
            throw new Error('Invalid cleanup selection')
        seen.add(ref.id)
        return { id: ref.id, instance: ref.instance }
    })
}

/**
 * Compares a selection with the inventory the collector reported, the way the server compares it.
 *
 * @param {{ id: string, instance: string }[]} selection The selected objects.
 * @param {object[]} resources The resources of the `cleanupInventory` section.
 * @returns {{ items: object[], changes: { id: string, change: string }[] }} The objects as the collector must
 * name them, and one change per object that moved.
 */
function resolveSelection(selection, resources) {
    const byId = new Map(resources.map((resource) => [resource.id, resource]))
    const items = []
    const changes = []
    for (const { id, instance } of selection) {
        const current = byId.get(id)
        if (!current) changes.push({ id, change: 'missing' })
        else if (current.instance !== instance) changes.push({ id, change: 'recreated' })
        else if (current.executable !== true || current.kind === 'systemLog' || current.facts?.keep === true)
            changes.push({ id, change: 'notSelectable' })
        else if (current.inUse === true) changes.push({ id, change: 'inUse' })
        else items.push({ id, kind: current.kind, name: current.name, instance: current.instance })
    }
    return { items, changes }
}

/**
 * The status of a finished job from the results of its items.
 *
 * @param {object[]} items The items of the job with their results.
 * @param {boolean} reported Whether the collector reported results at all.
 * @returns {string} `succeeded`, `partial`, `failed` or `cancelled`.
 */
function statusOf(items, reported) {
    if (!reported) return 'failed'
    const count = (status) => items.filter((item) => item.status === status).length
    const cancelled = count('cancelled')
    const unfinished = count('failed') + cancelled + count('pending')
    if (unfinished === 0) return 'succeeded'
    if (cancelled === items.length) return 'cancelled'
    return unfinished === items.length ? 'failed' : 'partial'
}

/**
 * Whether two selections name the same objects, whatever their order.
 *
 * @param {{ id: string, instance: string }[]} left One selection.
 * @param {{ id: string, instance: string }[]} right Another selection.
 * @returns {boolean} `true` when both hold the same ids with the same instances.
 */
function sameSelection(left, right) {
    if (left.length !== right.length) return false
    const instances = new Map(right.map(({ id, instance }) => [id, instance]))
    return left.every(({ id, instance }) => instances.get(id) === instance)
}

/**
 * Builds the record of a finished job from what the collector answered.
 *
 * @param {object} fields The job.
 * @param {string} fields.id Identifier of the job.
 * @param {'dryRun' | 'execute'} fields.mode What the job did.
 * @param {object[]} fields.items The objects the job named, as the collector received them.
 * @param {object | undefined} fields.outcome The answer of the collector.
 * @param {string | null} fields.dryRunId The dry run an execution was approved from.
 * @param {number} fields.startedAt When the job started, in epoch milliseconds.
 * @param {number} fields.finishedAt When the job ended, in epoch milliseconds.
 * @returns {object} The job record.
 */
function finishedJob({ id, mode, items, outcome, dryRunId, startedAt, finishedAt }) {
    const results = new Map((outcome?.output?.cleanup?.results ?? []).map((result) => [result.id, result]))
    const jobItems = items.map(({ id: itemId, kind, name, instance }) => {
        const result = results.get(itemId)
        return {
            id: itemId,
            kind,
            name,
            instance,
            status: result?.status ?? 'pending',
            attempts: result?.attempts ?? 0,
            retryable: result?.retryable ?? false,
            estimatedBytes: result?.estimatedBytes ?? null,
            reclaimedBytes: result?.reclaimedBytes ?? null,
            reclaimedExact: result?.reclaimedBytes !== undefined,
            message: result?.message ?? null,
        }
    })
    const status = statusOf(jobItems, results.size > 0)
    const failure = outcome?.failure
        ? {
              code: String(outcome.failure.code ?? 'cleanupFailed').slice(0, maxFailureCodeLength),
              message: String(outcome.failure.message ?? '').slice(0, maxFailureMessageLength),
          }
        : null
    const wouldRemove = jobItems.some((item) => item.status === 'wouldRemove')
    return {
        id,
        mode,
        status,
        dryRunId,
        approvedJobId: null,
        failure,
        items: jobItems,
        approvableUntil:
            mode === 'dryRun' && status === 'succeeded' && wouldRemove
                ? new Date(finishedAt + approvalWindowMs).toISOString()
                : null,
        createdAt: new Date(startedAt).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(finishedAt).toISOString(),
    }
}

/**
 * Creates the local cleanup of the desktop app.
 *
 * The collector does the work behind its own gate: it authorizes the capabilities again and checks every
 * object right before it acts. This module adds what the desktop shell owes the user: the selection is resolved
 * against the inventory of the collector, an execution needs the dry run that was just made for exactly that
 * selection, within the approval window and after a native confirmation, and only one job runs at a time.
 *
 * @param {object} options Dependencies.
 * @param {{
 *   cleanup: (dryRun: boolean, items: object[]) => Promise<object>,
 *   cleanupInventory: () => object | undefined,
 *   cleanupJobs: () => object[],
 *   saveCleanupJob: (job: object) => void,
 * }} options.collector The local collector.
 * @param {(request: { title: string, message: string, detail: string }) => Promise<boolean>} options.confirm Asks
 * the user in a native dialog and resolves `true` only when the user agrees to the removal.
 * @param {() => number} [options.now] Clock in epoch milliseconds, replaceable in tests.
 * @param {() => string} [options.newId] Identifier source, replaceable in tests.
 * @returns {{
 *   jobs: () => object[],
 *   dryRun: (refs: unknown) => Promise<object>,
 *   execute: (dryRunId: unknown, refs: unknown) => Promise<object>,
 * }} The controls behind the IPC channels.
 */
function createLocalCleanup({ collector, confirm, now = Date.now, newId = randomUUID }) {
    let running = false
    let active
    let approvable

    function describe(job) {
        const canApprove =
            approvable?.job.id === job.id &&
            job.approvedJobId === null &&
            job.approvableUntil !== null &&
            Date.parse(job.approvableUntil) > now() &&
            !running
        return { ...job, canApprove }
    }

    function guardIdle() {
        if (running) throw new Error('Another cleanup is in progress.')
    }

    async function run(mode, items, dryRunId) {
        const id = newId()
        const startedAt = now()
        running = true
        active = {
            id,
            mode,
            status: 'running',
            dryRunId,
            approvedJobId: null,
            failure: null,
            items: items.map((item) => ({
                ...item,
                status: 'pending',
                attempts: 0,
                retryable: false,
                estimatedBytes: null,
                reclaimedBytes: null,
                reclaimedExact: false,
                message: null,
            })),
            approvableUntil: null,
            createdAt: new Date(startedAt).toISOString(),
            startedAt: new Date(startedAt).toISOString(),
            finishedAt: null,
        }
        let outcome
        try {
            outcome = await collector.cleanup(mode === 'dryRun', items)
        } catch (error) {
            outcome = {
                status: 'failed',
                failure: {
                    code: 'collectorUnavailable',
                    message: error instanceof Error ? error.message : 'Cleanup failed.',
                },
            }
        } finally {
            running = false
            active = undefined
        }
        const job = finishedJob({ id, mode, items, outcome, dryRunId, startedAt, finishedAt: now() })
        collector.saveCleanupJob(job)
        return job
    }

    return {
        /**
         * Lists the local cleanup jobs.
         *
         * @returns {object[]} The running job first, then the kept jobs, newest first.
         */
        jobs() {
            const kept = collector.cleanupJobs().map(describe)
            return active ? [{ ...active, canApprove: false }, ...kept.filter(({ id }) => id !== active.id)] : kept
        },
        /**
         * Checks the selected objects without removing anything.
         *
         * @param {unknown} refs The selected objects, each by id and the instance the user saw.
         * @returns {Promise<object>} `{ status: 'job', job }` with the finished dry run, or
         * `{ status: 'changed', message, changes }` when a selected object moved.
         */
        async dryRun(refs) {
            const selection = parseSelection(refs)
            guardIdle()
            const resources = collector.cleanupInventory()?.resources
            if (!Array.isArray(resources))
                throw new Error('The local collector has not reported its cleanup inventory yet.')
            const { items, changes } = resolveSelection(selection, resources)
            if (changes.length > 0) {
                return { status: 'changed', message: 'Some selected objects changed since you selected them.', changes }
            }
            approvable = undefined
            const job = await run('dryRun', items, null)
            const removable = job.items.filter((item) => item.status === 'wouldRemove')
            if (job.approvableUntil !== null) {
                approvable = {
                    job,
                    items: removable.map(({ id, kind, name, instance }) => ({ id, kind, name, instance })),
                }
            }
            return { status: 'job', job: describe(job) }
        },
        /**
         * Removes what the last successful dry run would remove, after the user confirmed it natively.
         *
         * @param {unknown} dryRunId Identifier of the dry run to approve.
         * @param {unknown} refs The objects the dry run would remove, each by id and instance.
         * @param {unknown} [risks] How the wizard rates those objects. Optional; invalid parts are dropped and the
         * dialog then says only what it always said. Risks only add warnings to the dialog.
         * @returns {Promise<object>} `{ status: 'job', job }` with the finished execution.
         * @throws {Error} When the dry run is not the last one, expired, names other objects, or the user declined.
         */
        async execute(dryRunId, refs, risks) {
            const selection = parseSelection(refs)
            guardIdle()
            const dryRun = approvable
            if (typeof dryRunId !== 'string' || dryRun?.job.id !== dryRunId) {
                throw new Error('This dry run can no longer be approved. Run it again.')
            }
            if (now() >= Date.parse(dryRun.job.approvableUntil)) {
                approvable = undefined
                throw new Error('The dry run is older than 15 minutes. Run it again.')
            }
            if (!sameSelection(selection, dryRun.items)) {
                throw new Error('The selection does not match the dry run. Run it again.')
            }
            const warnings = parseRisks(risks, dryRun.items)
            running = true
            let confirmed
            try {
                confirmed = await confirm(confirmation(dryRun, warnings))
            } finally {
                running = false
            }
            if (!confirmed) throw new Error('The cleanup was not confirmed.')
            if (approvable !== dryRun || now() >= Date.parse(dryRun.job.approvableUntil)) {
                throw new Error('The dry run is older than 15 minutes. Run it again.')
            }
            guardIdle()
            approvable = undefined
            const job = await run('execute', dryRun.items, dryRun.job.id)
            const approved = { ...dryRun.job, approvedJobId: job.id, approvableUntil: null }
            collector.saveCleanupJob(approved)
            return { status: 'job', job: describe(job) }
        },
    }
}

/**
 * The lines that warn about high risk objects: each one with its reasons, so the user reads why before confirming.
 *
 * @param {{ id: string, level: string, reasons: string[] }[]} high The high and protected risks, validated.
 * @param {{ id: string, kind: string, name: string }[]} items The objects the dry run would remove.
 * @returns {string[]} The lines, followed by an empty line.
 */
function highRiskLines(high, items) {
    const byId = new Map(items.map((item) => [item.id, item]))
    const count = high.length === 1 ? '1 object is high risk' : `${high.length} objects are high risk`
    const lines = high.map(({ id, reasons }) => {
        const item = byId.get(id)
        const because = reasons.length > 0 ? `: ${reasons.join('; ')}` : ''
        return `• ${item.name} (${item.kind})${because}`
    })
    return [`${count}. Check them before you continue.`, ...lines, '']
}

/**
 * The words of the native confirmation: what is removed and how much space it is expected to free. Risks add a
 * warning for high risk objects and a summary line for medium risk ones. Without risks the text is the plain one.
 *
 * @param {{ job: object, items: object[] }} dryRun The approved dry run.
 * @param {{ id: string, level: string, reasons: string[] }[]} [risks] The validated risks of the objects.
 * @returns {{ title: string, message: string, detail: string }} The text of the dialog.
 */
function confirmation({ job, items }, risks = []) {
    const sizes = new Map(job.items.map((item) => [item.id, item.estimatedBytes]))
    const listed = items.slice(0, maxListedItems).map(({ id, kind, name }) => {
        const size = sizes.get(id)
        return `• ${name} (${kind}${typeof size === 'number' ? `, about ${formatBytes(size)}` : ''})`
    })
    const more = items.length - listed.length
    const estimate = items.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0)
    const noun = items.length === 1 ? 'object' : 'objects'
    const high = risks.filter(({ level }) => level === 'high' || level === 'protected')
    const medium = risks.filter(({ level }) => level === 'medium')
    const mediumBytes = medium.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0)
    const mediumSize = mediumBytes > 0 ? ` (about ${formatBytes(mediumBytes)})` : ''
    return {
        title: 'Remove Docker objects',
        message: `Remove ${items.length} Docker ${noun} from this machine?`,
        detail: [
            ...listed,
            ...(more > 0 ? [`and ${more} more`] : []),
            '',
            ...(high.length > 0 ? highRiskLines(high, items) : []),
            ...(medium.length > 0
                ? [
                      `${medium.length} ${medium.length === 1 ? 'object is' : 'objects are'} medium risk${mediumSize}: they can be needed again or are only recovered with effort.`,
                      '',
                  ]
                : []),
            estimate > 0 ? `Expected to free about ${formatBytes(estimate)}.` : 'The size it frees is not known.',
            'Removed objects cannot be restored. Anything that is in use now is skipped.',
        ].join('\n'),
    }
}

module.exports = { createLocalCleanup, approvalWindowMs }
