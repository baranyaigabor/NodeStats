/**
 * Connection of the viewer to the log stream of one workload. It opens the stream, hands lines and skipped
 * markers to the view, and keeps the connection alive: after a lost connection it resumes the same stream with the
 * `Last-Event-ID` of the last event it saw, backs off between attempts, and gives up with a clear reason when the
 * server refuses, the window ends or the attempts run out.
 * @module
 */
import {
    LogStreamDroppedSchema,
    LogStreamEndSchema,
    LogStreamOpenSchema,
    LogStreamRecordSchema,
    type LogStreamDropped,
    type LogStreamEnd,
    type LogStreamRecord,
} from '@fullstack-starter/shared'
import { createEventParser, type EventFrame } from './event-parser'
import {
    LOG_RECONNECT_DEFAULT_DELAY_MS,
    LOG_RECONNECT_MAX_ATTEMPTS,
    LOG_RECONNECT_MAX_DELAY_MS,
    LOG_RECONNECT_TOTAL_MAX,
    LOG_SILENCE_TIMEOUT_MS,
} from './log-limits'
import {
    isLogStreamRefusal,
    type LogStreamRefusal,
    type LogStreamTransport,
    type StreamEnd,
    type StreamFailure,
    type StreamBody,
    type StreamQuery,
    type StreamStatus,
} from './log-stream-types'

const HTTP_GONE = 410
const HTTP_REQUEST_TIMEOUT = 408
const HTTP_TOO_EARLY = 425
const HTTP_SERVER_ERROR = 500
const JITTER_SPREAD = 0.4
const JITTER_FLOOR = 0.8

/** Timer functions the session uses. Tests pass fakes. */
export interface SessionTimers {
    setTimeout(callback: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
}

/** Decoder of the response bytes. */
export interface SessionDecoder {
    decode(chunk?: Uint8Array, options?: { stream?: boolean }): string
}

/** What a session needs to run. */
export interface LogStreamSessionOptions {
    readonly transport: LogStreamTransport
    readonly nodeId: string
    readonly target: string
    readonly windowSeconds: number
    readonly tail?: number
    readonly onStatus: (status: StreamStatus) => void
    readonly onRecord: (record: LogStreamRecord) => void
    readonly onDropped: (dropped: LogStreamDropped) => void
    readonly timers?: SessionTimers
    readonly now?: () => number
    readonly random?: () => number
    readonly createDecoder?: () => SessionDecoder
}

/** Control of a running session. */
export interface LogStreamSession {
    /** Opens a new stream. It does nothing while a stream is connecting, live or reconnecting. */
    start(): void
    /** Ends the stream on the server and in the view. */
    stop(): void
    /** What the connection is doing now. */
    status(): StreamStatus
}

type Outcome =
    | { readonly kind: 'ended'; readonly end: LogStreamEnd }
    | { readonly kind: 'lost' }
    | { readonly kind: 'refused'; readonly refusal: LogStreamRefusal }
    | { readonly kind: 'failed'; readonly failure: StreamFailure }
    | { readonly kind: 'aborted' }

const defaultTimers: SessionTimers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function eventNumber(value: string | undefined): number | undefined {
    return value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : undefined
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text)
    } catch {
        return undefined
    }
}

function refusalFailure(refusal: LogStreamRefusal): StreamFailure {
    return { code: refusal.code ?? `HTTP_${refusal.status}`, message: refusal.message, status: refusal.status }
}

function isTransient(refusal: LogStreamRefusal): boolean {
    return (
        refusal.status >= HTTP_SERVER_ERROR ||
        refusal.status === HTTP_REQUEST_TIMEOUT ||
        refusal.status === HTTP_TOO_EARLY
    )
}

class Session implements LogStreamSession {
    private current: StreamStatus = { phase: 'idle' }
    private runId = 0
    private controller?: AbortController
    private waiting?: { timer: unknown; wake: () => void }
    private streamId?: string
    private lastEventId?: number
    private lastSequence = 0
    private windowEndsAt?: number
    private hintMs = LOG_RECONNECT_DEFAULT_DELAY_MS
    private opened = false
    private readonly timers: SessionTimers
    private readonly now: () => number
    private readonly random: () => number

    constructor(private readonly options: LogStreamSessionOptions) {
        this.timers = options.timers ?? defaultTimers
        this.now = options.now ?? Date.now
        this.random = options.random ?? Math.random
    }

    status(): StreamStatus {
        return this.current
    }

    start(): void {
        const { phase } = this.current
        if (phase === 'connecting' || phase === 'live' || phase === 'reconnecting') return
        this.streamId = undefined
        this.lastEventId = undefined
        this.lastSequence = 0
        this.windowEndsAt = undefined
        this.hintMs = LOG_RECONNECT_DEFAULT_DELAY_MS
        const run = ++this.runId
        this.setStatus({ phase: 'connecting' })
        void this.run(run)
    }

    stop(): void {
        const { phase } = this.current
        if (phase === 'idle' || phase === 'ended' || phase === 'failed') return
        this.runId++
        this.controller?.abort()
        this.waiting?.wake()
        const streamId = this.streamId
        if (streamId !== undefined) void this.options.transport.cancel(this.options.nodeId, streamId)
        this.setStatus({ phase: 'ended', end: { reason: 'stopped' }, windowEndsAt: this.windowEndsAt })
    }

    private setStatus(status: StreamStatus): void {
        this.current = status
        this.options.onStatus(status)
    }

    private isCurrent(run: number): boolean {
        return run === this.runId
    }

    private async run(run: number): Promise<void> {
        let attempt = 0
        let reconnects = 0
        while (this.isCurrent(run)) {
            this.opened = false
            const outcome = await this.attempt(run)
            if (!this.isCurrent(run) || outcome.kind === 'aborted') return
            if (this.opened) attempt = 0
            const verdict = this.judge(outcome)
            if (verdict.kind === 'stop') {
                this.setStatus(verdict.status)
                return
            }
            attempt++
            reconnects++
            if (attempt > LOG_RECONNECT_MAX_ATTEMPTS || reconnects > LOG_RECONNECT_TOTAL_MAX) {
                this.setStatus({
                    phase: 'failed',
                    failure: { code: 'CONNECTION_LOST', message: 'The connection to the server was lost.' },
                })
                return
            }
            const windowEnded = this.windowEndsAt !== undefined && this.now() >= this.windowEndsAt
            if (windowEnded) {
                this.setStatus({ phase: 'ended', end: { reason: 'windowEnded' }, windowEndsAt: this.windowEndsAt })
                return
            }
            await this.backoff(attempt)
        }
    }

    private judge(outcome: Outcome): { kind: 'retry' } | { kind: 'stop'; status: StreamStatus } {
        switch (outcome.kind) {
            case 'ended': {
                const { reason, reconnect, message } = outcome.end
                if (reconnect) return { kind: 'retry' }
                const end: StreamEnd = { reason, message }
                return { kind: 'stop', status: { phase: 'ended', end, windowEndsAt: this.windowEndsAt } }
            }
            case 'lost':
                return { kind: 'retry' }
            case 'failed':
                return { kind: 'stop', status: { phase: 'failed', failure: outcome.failure } }
            case 'refused': {
                const { refusal } = outcome
                if (refusal.status === HTTP_GONE) {
                    return {
                        kind: 'stop',
                        status: { phase: 'ended', end: { reason: 'gone' }, windowEndsAt: this.windowEndsAt },
                    }
                }
                if (isTransient(refusal)) return { kind: 'retry' }
                return { kind: 'stop', status: { phase: 'failed', failure: refusalFailure(refusal) } }
            }
            case 'aborted':
                return { kind: 'retry' }
            default: {
                const unreachable: never = outcome
                throw new Error(`Unknown outcome ${JSON.stringify(unreachable)}`)
            }
        }
    }

    private query(): StreamQuery {
        if (this.streamId !== undefined) return { streamId: this.streamId }
        const { target, windowSeconds, tail } = this.options
        return { target, windowSeconds, tail }
    }

    private async attempt(run: number): Promise<Outcome> {
        const controller = new AbortController()
        this.controller = controller
        let silent = false
        let silence: unknown
        const arm = () => {
            this.timers.clearTimeout(silence)
            silence = this.timers.setTimeout(() => {
                silent = true
                controller.abort()
            }, LOG_SILENCE_TIMEOUT_MS)
        }
        const interrupted = (): Outcome =>
            silent || !controller.signal.aborted ? { kind: 'lost' } : { kind: 'aborted' }
        arm()
        try {
            const body = await this.options.transport.open({
                nodeId: this.options.nodeId,
                query: this.query(),
                lastEventId: this.lastEventId,
                signal: controller.signal,
            })
            return await this.read(body, run, arm, interrupted)
        } catch (error) {
            if (isLogStreamRefusal(error)) return { kind: 'refused', refusal: error }
            return interrupted()
        } finally {
            this.timers.clearTimeout(silence)
        }
    }

    private async read(body: StreamBody, run: number, arm: () => void, interrupted: () => Outcome): Promise<Outcome> {
        const reader = body.getReader()
        const decoder = this.options.createDecoder?.() ?? new TextDecoder()
        let outcome: Outcome | undefined
        const parser = createEventParser((frame) => {
            outcome ??= this.handle(frame, run)
        })
        try {
            while (outcome === undefined) {
                const { done, value } = await reader.read()
                if (done) break
                arm()
                parser.push(decoder.decode(value, { stream: true }))
            }
        } catch {
            outcome ??= interrupted()
        } finally {
            await reader.cancel().catch(() => undefined)
        }
        return outcome ?? { kind: 'lost' }
    }

    private remember(frame: EventFrame, sequence: number): void {
        const id = eventNumber(frame.id) ?? sequence
        this.lastEventId = Math.max(this.lastEventId ?? 0, id)
        if (frame.retry !== undefined && frame.retry > 0) this.hintMs = frame.retry
    }

    private handle(frame: EventFrame, run: number): Outcome | undefined {
        if (!this.isCurrent(run)) return { kind: 'aborted' }
        const payload = parseJson(frame.data)
        switch (frame.event) {
            case 'open':
                return this.handleOpen(frame, payload)
            case 'log': {
                const record = LogStreamRecordSchema.safeParse(payload)
                if (record.success && record.data.sequence > this.lastSequence) {
                    this.lastSequence = record.data.sequence
                    this.remember(frame, record.data.sequence)
                    this.options.onRecord(record.data)
                }
                return undefined
            }
            case 'dropped': {
                const dropped = LogStreamDroppedSchema.safeParse(payload)
                if (dropped.success && dropped.data.sequence > this.lastSequence) {
                    this.lastSequence = dropped.data.sequence
                    this.remember(frame, dropped.data.sequence)
                    this.options.onDropped(dropped.data)
                }
                return undefined
            }
            case 'end': {
                const end = LogStreamEndSchema.safeParse(payload)
                if (!end.success) return { kind: 'lost' }
                this.remember(frame, end.data.sequence)
                return { kind: 'ended', end: end.data }
            }
            default:
                return undefined
        }
    }

    private handleOpen(frame: EventFrame, payload: unknown): Outcome | undefined {
        const open = LogStreamOpenSchema.safeParse(payload)
        if (!open.success) {
            return {
                kind: 'failed',
                failure: { code: 'INVALID_RESPONSE', message: 'The server sent an unexpected log stream answer.' },
            }
        }
        this.streamId = open.data.streamId
        this.windowEndsAt = Date.parse(open.data.windowEndsAt)
        this.hintMs = open.data.retryMs
        this.opened = true
        this.remember(frame, open.data.sequence)
        this.setStatus({
            phase: 'live',
            streamId: open.data.streamId,
            windowEndsAt: this.windowEndsAt,
            resumed: open.data.resumed,
        })
        return undefined
    }

    private backoff(attempt: number): Promise<void> {
        const growth = this.hintMs * 2 ** Math.max(0, attempt - 1)
        const jitter = JITTER_FLOOR + this.random() * JITTER_SPREAD
        const delay = Math.round(Math.min(LOG_RECONNECT_MAX_DELAY_MS, growth) * jitter)
        this.setStatus({
            phase: 'reconnecting',
            attempt,
            retryAt: this.now() + delay,
            streamId: this.streamId,
            windowEndsAt: this.windowEndsAt,
        })
        return new Promise((resolve) => {
            const wake = () => {
                this.timers.clearTimeout(this.waiting?.timer)
                this.waiting = undefined
                resolve()
            }
            this.waiting = { timer: this.timers.setTimeout(wake, delay), wake }
        })
    }
}

/**
 * Creates the session of one workload's log stream. Nothing happens until {@link LogStreamSession.start}.
 * @param options Transport, target and the callbacks that receive lines, markers and status changes.
 */
export function createLogStreamSession(options: LogStreamSessionOptions): LogStreamSession {
    return new Session(options)
}
