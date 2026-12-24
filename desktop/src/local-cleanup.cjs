/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { randomUUID } = require('node:crypto')

const approvalWindowMs = 900_000
const maxItems = 64
const maxIdLength = 820
const maxTextLength = 300
const maxListedItems = 12
const maxFailureCodeLength = 64
const maxFailureMessageLength = 400
const maxProtections = 200
const maxProtectionLabelLength = 200
const protectionKinds = ['item', 'imageRepository', 'composeProjectVolume']
const keepLabelReason = 'Protected by the label nodestats.cleanup=keep'
const engines = ['docker', 'kubernetes', 'system']
const resourceKinds = [
    'image',
    'danglingLayer',
    'volume',
    'buildCache',
    'stoppedContainer',
    'unusedClaim',
    'finishedPod',
    'systemLog',
]

function isValidSegment(segment) {
    if (segment.length < 1 || segment.length > 200) return false
    for (let index = 0; index < segment.length; index += 1) {
        if (segment.charCodeAt(index) <= 0x1f) return false
    }
    return true
}

function isValidItemId(value) {
    if (value.length < 1 || value.length > maxIdLength) return false
    const parts = value.split('/')
    return (
        parts.length === 5 &&
        engines.includes(parts[0]) &&
        isValidSegment(parts[1]) &&
        isValidSegment(parts[2]) &&
        resourceKinds.includes(parts[3]) &&
        isValidSegment(parts[4])
    )
}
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

function clipText(text, max) {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function imageRepositoryOf(resource) {
    if (resource?.kind !== 'image') return null
    if (typeof resource.facts?.repository === 'string' && resource.facts.repository.length > 0) {
        return resource.facts.repository
    }
    const name = typeof resource.name === 'string' ? resource.name : ''
    const slash = name.lastIndexOf('/')
    const colon = name.lastIndexOf(':')
    const repository = colon > slash ? name.slice(0, colon) : name
    return repository.length > 0 ? repository : null
}

function parseProtectionInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid cleanup protection')
    const keys = Object.keys(input)
    if (keys.some((key) => !['kind', 'value', 'label'].includes(key))) throw new Error('Invalid cleanup protection')
    if (!protectionKinds.includes(input.kind)) throw new Error('Invalid cleanup protection')
    if (typeof input.value !== 'string') throw new Error('Invalid cleanup protection')
    const value = input.value.trim()
    if (value.length < 1 || value.length > maxTextLength || value.includes('\u0000')) {
        throw new Error('Invalid cleanup protection')
    }
    if (input.kind === 'item' && !isValidItemId(value)) {
        throw new Error('Invalid cleanup protection')
    }
    let label = null
    if (input.label !== undefined) {
        if (typeof input.label !== 'string') throw new Error('Invalid cleanup protection')
        const trimmed = input.label.trim()
        if (trimmed.length < 1 || trimmed.length > maxProtectionLabelLength || trimmed.includes('\u0000')) {
            throw new Error('Invalid cleanup protection')
        }
        label = trimmed
    }
    return { kind: input.kind, value, label }
}

function matchProtection(resource, id, protections) {
    for (const protection of protections) {
        if (protection.kind === 'item' && protection.value === id) {
            return { id, source: 'pin', reason: 'Pinned by user', protectionId: protection.id }
        }
    }
    if (resource) {
        const repository = imageRepositoryOf(resource)
        for (const protection of protections) {
            if (protection.kind === 'imageRepository' && repository !== null && repository === protection.value) {
                return {
                    id,
                    source: 'pattern',
                    reason: clipText(`Protected by pattern: every image of ${protection.value}`, maxRiskReasonLength),
                    protectionId: protection.id,
                }
            }
            if (
                protection.kind === 'composeProjectVolume' &&
                resource.kind === 'volume' &&
                resource.facts?.composeProject === protection.value
            ) {
                return {
                    id,
                    source: 'pattern',
                    reason: clipText(
                        `Protected by pattern: every volume of project ${protection.value}`,
                        maxRiskReasonLength,
                    ),
                    protectionId: protection.id,
                }
            }
        }
        if (resource.facts?.keep === true) {
            return { id, source: 'label', reason: keepLabelReason, protectionId: null }
        }
    }
    return null
}

function findProtectedItems(selection, resources, protections) {
    const byId = new Map((resources ?? []).map((resource) => [resource.id, resource]))
    const found = []
    for (const { id } of selection) {
        const match = matchProtection(byId.get(id), id, protections)
        if (match) found.push(match)
    }
    return found
}

/**
 * Compares a selection with the inventory the collector reported, the way the server compares it.
 *
 * @param {{ id: string, instance: string }[]} selection The selected objects.
 * @param {object[]} resources The resources of the `cleanupInventory` section.
 * @returns {{ items: object[], changes: { id: string, change: string }[] }} The objects as the collector must
 * name them, and one change per object that moved.
 */
function resolveSelection(selection, resources, protections = []) {
    const byId = new Map(resources.map((resource) => [resource.id, resource]))
    const items = []
    const changes = []
    for (const { id, instance } of selection) {
        const current = byId.get(id)
        if (!current) changes.push({ id, change: 'missing' })
        else if (current.instance !== instance) changes.push({ id, change: 'recreated' })
        else if (
            current.executable !== true ||
            current.kind === 'systemLog' ||
            matchProtection(current, id, protections) !== null
        )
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
         * Lists the local cleanup protections (exact pins and patterns).
         *
         * @returns {object[]} The protections, newest first.
         */
        protections() {
            return collector.cleanupProtections ? collector.cleanupProtections() : []
        },
        /**
         * Adds a local pin or pattern protection. Repeating the same rule updates its label and returns it.
         *
         * @param {unknown} input `{ kind, value, label? }`.
         * @returns {object} The stored protection.
         */
        addProtection(input) {
            if (!collector.saveCleanupProtection) {
                throw new Error('This version of the desktop app cannot save cleanup protections.')
            }
            const parsed = parseProtectionInput(input)
            const current = this.protections()
            const exists = current.some((entry) => entry.kind === parsed.kind && entry.value === parsed.value)
            if (!exists && current.length >= maxProtections) {
                throw new Error(`At most ${maxProtections} cleanup protections can be saved on this machine.`)
            }
            return collector.saveCleanupProtection({
                id: newId(),
                kind: parsed.kind,
                value: parsed.value,
                label: parsed.label,
                createdAt: new Date(now()).toISOString(),
            })
        },
        /**
         * Removes a local cleanup protection by id.
         *
         * @param {unknown} id Protection identifier.
         * @returns {boolean} `true` when deleted.
         */
        removeProtection(id) {
            if (!collector.deleteCleanupProtection) {
                throw new Error('This version of the desktop app cannot remove cleanup protections.')
            }
            if (typeof id !== 'string' || id.trim().length === 0 || id.length > maxTextLength) {
                throw new Error('Invalid cleanup protection id')
            }
            return collector.deleteCleanupProtection(id)
        },
        /**
         * Checks the selected objects without removing anything.
         *
         * @param {unknown} refs The selected objects, each by id and the instance the user saw.
         * @returns {Promise<object>} `{ status: 'job', job }` with the finished dry run,
         * `{ status: 'protected', code: 'PROTECTED', message, protectedIds, items }` when protected, or
         * `{ status: 'changed', message, changes }` when a selected object moved.
         */
        async dryRun(refs) {
            const selection = parseSelection(refs)
            guardIdle()
            const resources = collector.cleanupInventory()?.resources
            if (!Array.isArray(resources))
                throw new Error('The local collector has not reported its cleanup inventory yet.')
            const protections = this.protections()
            const protectedItems = findProtectedItems(selection, resources, protections)
            if (protectedItems.length > 0) {
                return {
                    status: 'protected',
                    code: 'PROTECTED',
                    message: 'One or more selected objects are protected and cannot be removed',
                    protectedIds: protectedItems.map((entry) => entry.id),
                    items: protectedItems,
                }
            }
            const { items, changes } = resolveSelection(selection, resources, protections)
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
         * @returns {Promise<object>} `{ status: 'job', job }` with the finished execution, or
         * `{ status: 'protected', code: 'PROTECTED', message, protectedIds, items }` if a protection now matches.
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
            const resources = collector.cleanupInventory()?.resources ?? []
            const protectedItems = findProtectedItems(dryRun.items, resources, this.protections())
            if (protectedItems.length > 0) {
                return {
                    status: 'protected',
                    code: 'PROTECTED',
                    message: 'One or more selected objects are protected and cannot be removed',
                    protectedIds: protectedItems.map((entry) => entry.id),
                    items: protectedItems,
                }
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
            const protectedAfterConfirm = findProtectedItems(
                dryRun.items,
                collector.cleanupInventory()?.resources ?? [],
                this.protections(),
            )
            if (protectedAfterConfirm.length > 0) {
                return {
                    status: 'protected',
                    code: 'PROTECTED',
                    message: 'One or more selected objects are protected and cannot be removed',
                    protectedIds: protectedAfterConfirm.map((entry) => entry.id),
                    items: protectedAfterConfirm,
                }
            }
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
