import {
    CleanupOutcomeSchema,
    type CleanupItemResult,
    type CleanupOutcome,
    type ControlJobState,
} from '@fullstack-starter/shared'

/** An item of a job as the parser of the agent report needs it: its id and the size the dry run estimated. */
export type ReportedItem = { id: string; estimatedBytes: number | null }

/** What the agent said about the command that carried a job. */
export type ReportedCommand = {
    state: ControlJobState
    failureCode: string | null
    errorCode: string | null
    errorMessage: string | null
    logs: string | undefined
    structured: unknown
}

type ResultStatus = CleanupItemResult['status']

type Counts = Record<ResultStatus, number> & { reclaimedBytes: number }

type Entry = { id: string; status: ResultStatus; detail: string }

const MAX_MESSAGE_CHARS = 300

const NAMELESS_REASON = 'The agent did not name the reason'

const LABELS: Record<ResultStatus, string> = {
    removed: 'removed',
    wouldRemove: 'would remove',
    skippedInUse: 'skipped, in use',
    skippedMissing: 'skipped, missing',
    unsupported: 'unsupported',
    failed: 'failed',
    cancelled: 'cancelled',
}

const STATUSES = Object.keys(LABELS) as ResultStatus[]

const FAILURE_STATUS: ReadonlyMap<string, ResultStatus> = new Map([
    ['cleanupFailed', 'failed'],
    ['cleanupCancelled', 'cancelled'],
    ['notSupported', 'unsupported'],
])

const HEADINGS = { dryRun: 'Dry run', execute: 'Cleanup' } as const

const COUNTS_LINE =
    /^(?:(Dry run|Cleanup): )?(\d+) removed \((\d+) bytes reclaimed\), (\d+) would be removed, (\d+) skipped in use, (\d+) skipped missing, (\d+) unsupported, (\d+) failed, (\d+) cancelled/

type ParsedCounts = { heading: string | null; counts: Counts; length: number }

function parseCounts(text: string): ParsedCounts | null {
    const match = COUNTS_LINE.exec(text)
    if (!match) return null
    const [, heading, removed, reclaimed, wouldRemove, inUse, missing, unsupported, failed, cancelled] = match
    const number = (value: string | undefined) => Number(value)
    return {
        heading: heading ?? null,
        length: match[0].length,
        counts: {
            removed: number(removed),
            reclaimedBytes: number(reclaimed),
            wouldRemove: number(wouldRemove),
            skippedInUse: number(inUse),
            skippedMissing: number(missing),
            unsupported: number(unsupported),
            failed: number(failed),
            cancelled: number(cancelled),
        },
    }
}

function entryOf(text: string, ids: readonly string[], statuses: readonly ResultStatus[]): Entry | null {
    for (const status of statuses) {
        const prefix = `${LABELS[status]}: `
        if (!text.startsWith(prefix)) continue
        const rest = text.slice(prefix.length)
        const id = ids
            .filter((candidate) => rest === candidate || rest.startsWith(`${candidate} (`))
            .reduce<string | null>(
                (best, candidate) => (best === null || candidate.length > best.length ? candidate : best),
                null,
            )
        return id === null ? null : { id, status, detail: rest.slice(id.length) }
    }
    return null
}

function messageOf(detail: string): string | undefined {
    if (!detail.startsWith(' (')) return undefined
    const text = detail.slice(2).replace(/\)$/, '').trim()
    return text ? text.slice(0, MAX_MESSAGE_CHARS) : undefined
}

function reclaimedShares(total: number, removed: readonly ReportedItem[]): Map<string, number> {
    const shares = new Map<string, number>()
    if (total <= 0 || removed.length === 0) return shares
    const weights = removed.map((item) => item.estimatedBytes ?? 0)
    const sum = weights.reduce((left, right) => left + right, 0)
    let given = 0
    removed.forEach((item, index) => {
        const last = index === removed.length - 1
        const ratio = sum > 0 ? weights[index]! / sum : 1 / removed.length
        const share = last ? Math.max(0, total - given) : Math.min(total - given, Math.floor(total * ratio))
        given += share
        shares.set(item.id, share)
    })
    return shares
}

type Decided = { status: ResultStatus; message?: string }

function toOutcome(
    decided: ReadonlyMap<string, Decided>,
    items: readonly ReportedItem[],
    reclaimedBytes: number,
    dryRun: boolean,
): CleanupOutcome {
    const known = items.filter((item) => decided.has(item.id))
    const removed = known.filter((item) => decided.get(item.id)!.status === 'removed')
    const shares = reclaimedShares(reclaimedBytes, removed)
    const results = known.map<CleanupItemResult>((item) => {
        const { status, message } = decided.get(item.id)!
        return {
            id: item.id,
            status,
            attempts: 1,
            retryable: status === 'failed',
            ...(message === undefined ? {} : { message }),
            ...(status === 'removed' ? { reclaimedBytes: shares.get(item.id) ?? 0, reclaimedExact: false } : {}),
        }
    })
    return { dryRun, results }
}

/**
 * Turns the text report of a cleanup command that ended `succeeded` into an outcome. The report lists one line per
 * item (`<label>: <id>` with an optional `(<message>)`) and ends with a line of counts under the heading `Dry run`
 * or `Cleanup`. Lines are matched against the ids of the job, never taken as ids, so an item that is not part of the
 * job can not appear. The agent states the reclaimed bytes for the whole job, so the server splits them over the
 * removed items in proportion to their estimated sizes.
 *
 * @param logs The `logs` of the result frame.
 * @param items The items of the job.
 * @param dryRun Whether the job was a dry run; a report of the other kind is refused.
 * @returns The outcome, or `null` when the text is not a report of this job.
 */
export function outcomeFromReport(
    logs: string | undefined,
    items: readonly ReportedItem[],
    dryRun: boolean,
): CleanupOutcome | null {
    if (!logs) return null
    const lines = logs.split('\n')
    let summary = lines.length - 1
    while (summary >= 0 && !parseCounts(lines[summary]!)?.heading) summary -= 1
    if (summary < 0) return null
    const parsed = parseCounts(lines[summary]!)!
    if (parsed.heading !== HEADINGS[dryRun ? 'dryRun' : 'execute']) return null
    const ids = items.map((item) => item.id)
    const decided = new Map<string, Decided>()
    for (const line of lines.slice(0, summary)) {
        const entry = entryOf(line, ids, STATUSES)
        if (entry && !decided.has(entry.id))
            decided.set(entry.id, { status: entry.status, message: messageOf(entry.detail) })
    }
    return toOutcome(decided, items, parsed.counts.reclaimedBytes, dryRun)
}

function problemEntries(text: string, ids: readonly string[], status: ResultStatus): Entry[] {
    const entries: Entry[] = []
    for (const part of text.split('; ')) {
        const entry = entryOf(part, ids, [status])
        if (entry) entries.push(entry)
        else if (entries.length > 0) entries[entries.length - 1]!.detail += `; ${part}`
    }
    return entries
}

function inferredStatus(counts: Counts, listed: readonly Entry[], remaining: number): ResultStatus | null {
    const left = { ...counts }
    for (const entry of listed) left[entry.status] = Math.max(0, left[entry.status] - 1)
    const open = STATUSES.filter((status) => left[status] > 0)
    return open.length === 1 && left[open[0]!] === remaining ? open[0]! : null
}

/**
 * Turns the message of a cleanup command that failed or was unavailable into an outcome. The message starts with
 * the counts of the job and names the first items that ended in the status of the error (`cleanupFailed` lists
 * failed items, `notSupported` unsupported ones), separated by `;`. Items the message names get their status and
 * reason. The other items are inferred only when the counts leave them exactly one possible status, otherwise they
 * stay out of the outcome and settle as not reported, which a retry can run again safely.
 *
 * @param code The error code of the result.
 * @param message The error message of the result.
 * @param items The items of the job.
 * @param dryRun Whether the job was a dry run.
 * @returns The outcome, or `null` when the message is not one of an agent that lists its counts.
 */
export function outcomeFromFailure(
    code: string | null,
    message: string | null,
    items: readonly ReportedItem[],
    dryRun: boolean,
): CleanupOutcome | null {
    const status = code === null ? undefined : FAILURE_STATUS.get(code)
    if (!status || !message) return null
    const parsed = parseCounts(message)
    if (!parsed || parsed.heading !== null) return null
    const ids = items.map((item) => item.id)
    const listed = problemEntries(message.slice(parsed.length).replace(/^\.\s*/, ''), ids, status)
    const decided = new Map<string, Decided>()
    for (const entry of listed) {
        if (!decided.has(entry.id)) decided.set(entry.id, { status, message: messageOf(entry.detail) })
    }
    const remaining = items.filter((item) => !decided.has(item.id))
    const inferred = inferredStatus(parsed.counts, listed, remaining.length)
    if (inferred) {
        for (const item of remaining) {
            decided.set(
                item.id,
                inferred === 'failed' ? { status: inferred, message: NAMELESS_REASON } : { status: inferred },
            )
        }
    }
    return toOutcome(decided, items, parsed.counts.reclaimedBytes, dryRun)
}

function measured(outcome: CleanupOutcome): CleanupOutcome {
    return {
        ...outcome,
        results: outcome.results.map((result) => ({
            ...result,
            reclaimedExact: result.status === 'removed' && result.reclaimedBytes !== undefined,
        })),
    }
}

/**
 * The outcome of a finished cleanup command, from the most precise source: the structured `output.cleanup` an
 * agent may send, the text report of a command that succeeded, or the counts in the message of a command that
 * failed. A source that does not parse is skipped, so nothing the agent said is ever trusted blindly.
 *
 * @param command What the agent reported for the command.
 * @param items The items of the job.
 * @param dryRun Whether the job was a dry run.
 * @returns The outcome, or `null` when nothing the agent said describes the items.
 */
export function outcomeOf(
    command: ReportedCommand,
    items: readonly ReportedItem[],
    dryRun: boolean,
): CleanupOutcome | null {
    const structured = CleanupOutcomeSchema.safeParse(command.structured)
    if (structured.success) return measured(structured.data)
    if (command.state === 'succeeded') return outcomeFromReport(command.logs, items, dryRun)
    if (command.state === 'failed')
        return outcomeFromFailure(command.errorCode ?? command.failureCode, command.errorMessage, items, dryRun)
    return null
}
