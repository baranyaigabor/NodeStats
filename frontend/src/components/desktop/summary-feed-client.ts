import {
    applySummaryFeedEvent,
    summaryFeedEventSchema,
    type SummaryFeedAlert,
    type SummaryFeedMirror,
    type SummaryFeedNode,
} from '@fullstack-starter/shared'
import { createSseParser } from './summary-feed-parser'

export const FEED_RETRY_BASE_MS = 1_000
export const FEED_RETRY_MAX_MS = 30_000
export const FEED_RESYNC_DELAY_MS = 500
export const FEED_DENIED_RETRY_MS = 60_000
export const FEED_UNSUPPORTED_RETRY_MS = 10 * 60_000
export const FEED_STALE_AFTER_MS = 45_000

/** The part of a stream reader the client uses. */
export type FeedReader = { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }

/** The body of an open event stream. */
export type FeedBody = { getReader(): FeedReader }

/** Raised when the server cannot or will not start a stream. */
export class SummaryFeedUnavailableError extends Error {
    constructor(
        message: string,
        readonly status?: number,
        readonly retryAfterMs?: number,
    ) {
        super(message)
        this.name = 'SummaryFeedUnavailableError'
    }
}

/**
 * `live` means the mirror is current and may be read instead of asking the summary API. Every other state means the
 * caller has to keep polling.
 */
export type SummaryFeedStatus = 'stopped' | 'connecting' | 'live' | 'waiting'

/** What the feed currently says, with the nodes ordered like the summary API orders them. */
export type SummaryFeedView = { nodes: SummaryFeedNode[]; alerts: readonly SummaryFeedAlert[] }

type Timers = {
    setTimeout(callback: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
}

export type SummaryFeedClientOptions = {
    /** Opens the stream. Rejects with {@link SummaryFeedUnavailableError} when the server answers with a refusal. */
    connect: (signal: AbortSignal) => Promise<FeedBody>
    timers?: Timers
    random?: () => number
    createDecoder?: () => { decode(chunk?: Uint8Array, options?: { stream?: boolean }): string }
    staleAfterMs?: number
}

export type SummaryFeedClient = {
    start(): void
    stop(): void
    status(): SummaryFeedStatus
    /** The current state of the account, or `undefined` while the feed is not live. */
    read(): SummaryFeedView | undefined
    /** Calls the listener after every frame and whenever the feed gains or loses the live state. */
    subscribe(listener: () => void): () => void
}

const byPosition = (a: SummaryFeedNode, b: SummaryFeedNode) =>
    a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const defaultTimers: Timers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Keeps a live copy of the node summaries of the account. It connects, rebuilds the state from the snapshot and the
 * changes, reconnects with a growing delay and asks for a fresh snapshot whenever a frame was lost. The caller never
 * waits for it: while the feed is not live, {@link SummaryFeedClient.read} returns nothing and the caller polls.
 *
 * @param options Transport and test seams.
 * @returns A client that is stopped until `start` is called.
 */
export function createSummaryFeedClient(options: SummaryFeedClientOptions): SummaryFeedClient {
    const timers = options.timers ?? defaultTimers
    const random = options.random ?? Math.random
    const staleAfterMs = options.staleAfterMs ?? FEED_STALE_AFTER_MS
    const createDecoder = options.createDecoder ?? (() => new TextDecoder())
    const listeners = new Set<() => void>()
    let status: SummaryFeedStatus = 'stopped'
    let mirror: SummaryFeedMirror | null = null
    let view: SummaryFeedView | undefined
    let attempt: AbortController | undefined
    let wake: (() => void) | undefined
    let sleeper: unknown
    let failures = 0
    let issued = 0
    let running = 0

    const isLive = () => status === 'live'

    const notify = () => {
        for (const listener of [...listeners]) listener()
    }

    const backoff = () => {
        failures += 1
        const base = Math.min(FEED_RETRY_MAX_MS, FEED_RETRY_BASE_MS * 2 ** (failures - 1))
        return base * (0.75 + random() * 0.25)
    }

    const retryAfter = (error: unknown): number => {
        if (!(error instanceof SummaryFeedUnavailableError)) return backoff()
        if (error.status === 401 || error.status === 403) return FEED_DENIED_RETRY_MS
        if (error.status === 404 || error.status === 405 || error.status === 501) return FEED_UNSUPPORTED_RETRY_MS
        const delay = backoff()
        return error.retryAfterMs === undefined ? delay : Math.max(delay, error.retryAfterMs)
    }

    const receive = (data: string): number | undefined => {
        const event = summaryFeedEventSchema.parse(JSON.parse(data))
        const result = applySummaryFeedEvent(mirror, event)
        switch (result.status) {
            case 'applied':
                mirror = result.mirror
                view = undefined
                if (event.type === 'snapshot') {
                    failures = 0
                    status = 'live'
                }
                notify()
                return undefined
            case 'resync':
                return FEED_RESYNC_DELAY_MS
            case 'ended': {
                const { reason } = result
                switch (reason) {
                    case 'lifetime':
                        return 0
                    case 'expired':
                    case 'shutdown':
                        return FEED_RESYNC_DELAY_MS
                    case 'overflow':
                    case 'unavailable':
                        return backoff()
                    default: {
                        const unreachable: never = reason
                        return unreachable
                    }
                }
            }
            default: {
                const unreachable: never = result
                return unreachable
            }
        }
    }

    let watchdog: unknown
    let stale = false
    const arm = () => {
        timers.clearTimeout(watchdog)
        watchdog = timers.setTimeout(() => {
            stale = true
            attempt?.abort()
        }, staleAfterMs)
    }

    const listen = async (body: FeedBody, id: number): Promise<number> => {
        const reader = body.getReader()
        const decoder = createDecoder()
        let leave: number | undefined
        const parser = createSseParser((message) => {
            if (id === running) leave ??= receive(message.data)
        })
        try {
            while (leave === undefined && id === running) {
                const { done, value } = await reader.read()
                if (done) return backoff()
                arm()
                if (value) parser.push(decoder.decode(value, { stream: true }))
            }
            return leave ?? 0
        } finally {
            void reader.cancel().catch(() => undefined)
        }
    }

    const cycle = async (id: number): Promise<number> => {
        const current = new AbortController()
        attempt = current
        stale = false
        status = 'connecting'
        try {
            arm()
            return await listen(await options.connect(current.signal), id)
        } catch (error) {
            if (id !== running) return 0
            return stale ? backoff() : retryAfter(error)
        } finally {
            if (id === running) {
                timers.clearTimeout(watchdog)
                const wasLive = isLive()
                mirror = null
                view = undefined
                status = 'waiting'
                if (wasLive) notify()
            }
        }
    }

    const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
            wake = resolve
            sleeper = timers.setTimeout(resolve, ms)
        })

    const run = async (id: number) => {
        while (id === running) {
            const delay = await cycle(id)
            if (id !== running) return
            if (delay > 0) await sleep(delay)
        }
    }

    return {
        start() {
            if (status !== 'stopped') return
            issued += 1
            running = issued
            status = 'connecting'
            void run(running)
        },
        stop() {
            if (status === 'stopped') return
            running = 0
            status = 'stopped'
            attempt?.abort()
            timers.clearTimeout(sleeper)
            timers.clearTimeout(watchdog)
            wake?.()
            mirror = null
            view = undefined
        },
        status: () => status,
        read() {
            if (status !== 'live' || !mirror) return undefined
            view ??= { nodes: [...mirror.nodes.values()].sort(byPosition), alerts: mirror.alerts }
            return view
        },
        subscribe(listener) {
            listeners.add(listener)
            return () => void listeners.delete(listener)
        },
    }
}
