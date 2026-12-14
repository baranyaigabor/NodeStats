/**
 * Deep link of a comparison. The link carries the selected nodes and workloads, the fixed time window, the
 * plotted channel and the account the comparison belongs to, so a reload, a new tab or the desktop app opens
 * exactly the same comparison.
 * @module
 */
import { z } from 'zod'
import { COMPARE_MAX_TARGETS, compareTargetId, monitorRangeLimit } from '@fullstack-starter/shared'
import { DEFAULT_COMPARE_CHANNEL, isCompareChannelId, type CompareChannelId } from './compare-channels'

/** Route of the comparison page. */
export const COMPARE_PATH = '/compare'

/** Longest query string that is accepted and produced. Desktop deep links allow 8192 characters in total. */
export const COMPARE_MAX_QUERY_LENGTH = 2048

/** Default length of a fresh comparison window. */
export const COMPARE_DEFAULT_WINDOW_MS = 3_600_000

const FUTURE_TOLERANCE_MS = 60_000
const TARGET_SEPARATOR = ','
const WORKLOAD_SEPARATOR = '~'
const MS_PER_SECOND = 1000
const COMPARE_PARAMS = ['t', 'from', 'to', 'ch', 'u'] as const

const nodeIdSchema = z.uuid()
const workloadIdSchema = z.string().regex(/^workload[.](docker|kubernetes|vm)[.][a-f0-9]{1,132}$/)
const accountSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const timeSchema = z.iso.datetime({ offset: true })

/** One selected node, or one workload of a node. */
export interface CompareTarget {
    readonly nodeId: string
    readonly workloadId?: string
}

/** Fixed window of a comparison as canonical UTC ISO timestamps. */
export interface CompareWindow {
    readonly from: string
    readonly to: string
}

/** Everything a comparison link restores. */
export interface CompareState {
    /** Account that owns the comparison. Absent in links built before the session was known. */
    readonly account?: string
    readonly targets: readonly CompareTarget[]
    readonly window: CompareWindow
    readonly channel: CompareChannelId
}

/** Outcome of reading a comparison link. */
export type CompareDecode =
    | { readonly ok: true; readonly state: CompareState; readonly fresh: boolean }
    | { readonly ok: false; readonly error: string }

/**
 * Creates the window a new comparison starts with: the last hour, frozen at `now`.
 * @param now Current time in epoch milliseconds.
 */
export function defaultCompareWindow(now: number): CompareWindow {
    return freezeCompareWindow(now - COMPARE_DEFAULT_WINDOW_MS, now)
}

/**
 * Freezes a time range into canonical absolute timestamps. A relative range such as "last hour" becomes a
 * fixed window the moment it is chosen, so it never slides after a reload.
 * @param startMs Window start in epoch milliseconds.
 * @param endMs Window end in epoch milliseconds.
 */
export function freezeCompareWindow(startMs: number, endMs: number): CompareWindow {
    return { from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString() }
}

/**
 * Returns the stable identifier of a target. It matches the identifier written to snapshot manifests.
 * @param target Node or workload target.
 */
export function targetId(target: CompareTarget): string {
    return compareTargetId(target.nodeId, target.workloadId)
}

/**
 * Builds the path that opens the comparison page, optionally with one node already selected. The page adds the
 * fixed window and the account when it opens.
 * @param nodeId Node to preselect.
 */
export function compareEntryHref(nodeId?: string): string {
    return nodeId ? `${COMPARE_PATH}?t=${encodeURIComponent(nodeId)}` : COMPARE_PATH
}

function encodeTarget(target: CompareTarget): string {
    return target.workloadId ? `${target.nodeId}${WORKLOAD_SEPARATOR}${target.workloadId}` : target.nodeId
}

/**
 * Serializes a comparison into a query string without the leading question mark.
 * @param state Comparison to encode.
 */
export function encodeCompareQuery(state: CompareState): string {
    const params = new URLSearchParams()
    if (state.targets.length) params.set('t', state.targets.map(encodeTarget).join(TARGET_SEPARATOR))
    params.set('from', state.window.from)
    params.set('to', state.window.to)
    params.set('ch', state.channel)
    if (state.account) params.set('u', state.account)
    return params.toString()
}

/**
 * Builds the path of a comparison, relative to the application origin.
 * @param state Comparison to open.
 */
export function compareHref(state: CompareState): string {
    return `${COMPARE_PATH}?${encodeCompareQuery(state)}`
}

/**
 * Builds the login address that returns to the same comparison after signing in.
 * @param query Query string of the open comparison page, without the leading question mark.
 */
export function compareLoginHref(query: string): string {
    const target = query ? `${COMPARE_PATH}?${query}` : COMPARE_PATH
    return `/login?${new URLSearchParams({ redirectTo: target })}`
}

function parseTarget(raw: string): CompareTarget | null {
    const [node, workload, ...rest] = raw.split(WORKLOAD_SEPARATOR)
    if (rest.length || !nodeIdSchema.safeParse(node).success) return null
    if (workload === undefined) return { nodeId: node }
    return workloadIdSchema.safeParse(workload).success ? { nodeId: node, workloadId: workload } : null
}

function parseTargets(raw: string | null): CompareTarget[] | string {
    if (!raw) return []
    const items = raw.split(TARGET_SEPARATOR)
    if (items.length > COMPARE_MAX_TARGETS) return `A comparison holds at most ${COMPARE_MAX_TARGETS} items.`
    const targets: CompareTarget[] = []
    for (const item of items) {
        const target = parseTarget(item)
        if (!target) return 'The link names an item that is not a valid node or workload.'
        targets.push(target)
    }
    if (new Set(targets.map(targetId)).size !== targets.length) return 'The link lists the same item twice.'
    return targets
}

function parseWindow(from: string | null, to: string | null, now: number): CompareWindow | string {
    if (!from || !to || !timeSchema.safeParse(from).success || !timeSchema.safeParse(to).success) {
        return 'The link has no valid fixed time window.'
    }
    const start = Date.parse(from)
    const end = Date.parse(to)
    if (!(end > start)) return 'The time window must end after it starts.'
    if (end - start > monitorRangeLimit * MS_PER_SECOND) return 'The time window is longer than 90 days.'
    if (end > now + FUTURE_TOLERANCE_MS) return 'The time window ends in the future.'
    return freezeCompareWindow(start, end)
}

function hasCompareParams(params: URLSearchParams): boolean {
    return COMPARE_PARAMS.some((name) => params.has(name))
}

/**
 * Reads a comparison link. Anything that is present but malformed is reported as an error instead of being
 * silently dropped, so a damaged link never opens a different comparison than the one it describes.
 * @param query Query string or parameters of the page URL.
 * @param now Current time in epoch milliseconds, used to reject windows in the future.
 * @returns The restored state, a fresh default when the link carries no comparison or no window (`fresh`
 * tells the page to write the complete link back), or an error message.
 */
export function decodeCompareQuery(query: string | URLSearchParams, now: number): CompareDecode {
    const params = typeof query === 'string' ? new URLSearchParams(query) : query
    if (params.toString().length > COMPARE_MAX_QUERY_LENGTH) return { ok: false, error: 'The link is too long.' }
    if (!hasCompareParams(params)) {
        return {
            ok: true,
            fresh: true,
            state: { targets: [], window: defaultCompareWindow(now), channel: DEFAULT_COMPARE_CHANNEL },
        }
    }
    const targets = parseTargets(params.get('t'))
    if (typeof targets === 'string') return { ok: false, error: targets }
    const windowAbsent = !params.has('from') && !params.has('to')
    const window = windowAbsent ? defaultCompareWindow(now) : parseWindow(params.get('from'), params.get('to'), now)
    if (typeof window === 'string') return { ok: false, error: window }
    const channel = params.get('ch') ?? DEFAULT_COMPARE_CHANNEL
    if (!isCompareChannelId(channel)) return { ok: false, error: 'The link names an unknown metric channel.' }
    const account = params.get('u')
    if (account !== null && !accountSchema.safeParse(account).success) {
        return { ok: false, error: 'The link names an invalid account.' }
    }
    return { ok: true, fresh: windowAbsent, state: { ...(account ? { account } : {}), targets, window, channel } }
}
