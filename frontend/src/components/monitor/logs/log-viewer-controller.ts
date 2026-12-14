/**
 * State holder of one log view. It joins the stream session, the bounded buffer and the filter, publishes a
 * snapshot at a bounded rate, and does the filter work in short slices. The React layer only subscribes to it,
 * so everything that matters is testable without a browser.
 * @module
 */
import type { LogStreamDropped, LogStreamRecord } from '@fullstack-starter/shared'
import { LogBuffer, type LogBufferSnapshot } from './log-buffer'
import { lineFromRecord, skippedFromDropped } from './log-entries'
import { compileLogFilter, EMPTY_LOG_FILTER, type LogFilterSpec } from './log-filter'
import { LOG_DEFAULT_WINDOW_SECONDS, LOG_RENDER_INTERVAL_MS } from './log-limits'
import {
    createLogStreamSession,
    type LogStreamSession,
    type SessionDecoder,
    type SessionTimers,
} from './log-stream-session'
import type { LogStreamTransport, StreamStatus } from './log-stream-types'

/** Everything the view renders. A new object exists only after something changed. */
export interface LogViewerSnapshot {
    readonly status: StreamStatus
    readonly buffer: LogBufferSnapshot
    /** What the user typed into the filter, valid or not. */
    readonly filter: LogFilterSpec
    /** Why the typed filter is not applied, when it is refused. The previous valid filter stays in effect. */
    readonly filterError?: string
}

/** What a controller needs. The optional parts exist for tests. */
export interface LogViewerOptions {
    readonly transport: LogStreamTransport
    readonly nodeId: string
    readonly target: string
    readonly timers?: SessionTimers
    readonly now?: () => number
    readonly random?: () => number
    readonly createDecoder?: () => SessionDecoder
}

const IDLE: StreamStatus = { phase: 'idle' }

/** Owner of the state of one log view. */
export class LogViewerController {
    private readonly buffer = new LogBuffer()
    private readonly listeners = new Set<() => void>()
    private readonly timers: SessionTimers
    private readonly now: () => number
    private session?: LogStreamSession
    private status: StreamStatus = IDLE
    private filter = EMPTY_LOG_FILTER
    private filterError?: string
    private snapshot?: LogViewerSnapshot
    private revision = -1
    private flushTimer?: unknown
    private destroyed = false

    constructor(private readonly options: LogViewerOptions) {
        this.timers = options.timers ?? {
            setTimeout: (callback, ms) => setTimeout(callback, ms),
            clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        }
        this.now = options.now ?? Date.now
    }

    /**
     * Subscribes to changes.
     * @param listener Called after every published change.
     * @returns Function that removes the listener.
     */
    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /** The current state. The same object is returned until something changes. */
    getSnapshot = (): LogViewerSnapshot => {
        const buffer = this.buffer.snapshot()
        if (this.snapshot && this.revision === buffer.revision) return this.snapshot
        this.revision = buffer.revision
        this.snapshot = { status: this.status, buffer, filter: this.filter, filterError: this.filterError }
        return this.snapshot
    }

    /**
     * Opens a new stream and clears the view, so the history the server replays never doubles lines.
     * @param windowSeconds How long the stream may stay open.
     */
    start(windowSeconds: number = LOG_DEFAULT_WINDOW_SECONDS): void {
        if (this.destroyed || this.isRunning()) return
        this.buffer.resume()
        this.buffer.clear()
        this.session = createLogStreamSession({
            transport: this.options.transport,
            nodeId: this.options.nodeId,
            target: this.options.target,
            windowSeconds,
            timers: this.timers,
            now: this.options.now,
            random: this.options.random,
            createDecoder: this.options.createDecoder,
            onStatus: (status) => this.setStatus(status),
            onRecord: (record) => this.receive(record),
            onDropped: (dropped) => this.receiveDropped(dropped),
        })
        this.session.start()
    }

    /** Ends the stream. The lines stay in view. */
    stop(): void {
        this.session?.stop()
    }

    /** Holds new lines back. The stream keeps running and the hold is bounded. */
    pause(): void {
        this.buffer.pause()
        this.flush()
    }

    /** Shows the lines held back, with a marker for the ones that did not fit. */
    resume(): void {
        this.buffer.resume()
        this.flush()
    }

    /** Removes every line from the view. */
    clear(): void {
        this.buffer.clear()
        this.flush()
    }

    /**
     * Applies a filter. A refused pattern keeps the previous filter and sets {@link LogViewerSnapshot.filterError}.
     * @param spec What the user typed.
     */
    setFilter(spec: LogFilterSpec): void {
        this.filter = spec
        this.snapshot = undefined
        const compiled = compileLogFilter(spec)
        if (compiled.ok) {
            this.filterError = undefined
            this.buffer.setFilter(compiled.filter)
        } else {
            this.filterError = compiled.message
        }
        this.flush()
    }

    /** Makes a destroyed controller usable again. React calls it when a component mounts, also after a strict mode remount. */
    activate(): void {
        this.destroyed = false
    }

    /** Ends the stream, drops the listeners and stops all timers. */
    destroy(): void {
        this.destroyed = true
        this.session?.stop()
        this.timers.clearTimeout(this.flushTimer)
        this.flushTimer = undefined
        this.listeners.clear()
    }

    private isRunning(): boolean {
        const { phase } = this.status
        return phase === 'connecting' || phase === 'live' || phase === 'reconnecting'
    }

    private setStatus(status: StreamStatus): void {
        this.status = status
        this.snapshot = undefined
        this.flush()
    }

    private receive(record: LogStreamRecord): void {
        this.buffer.append(lineFromRecord(record, this.buffer.nextKey()))
        this.scheduleFlush(LOG_RENDER_INTERVAL_MS)
    }

    private receiveDropped(dropped: LogStreamDropped): void {
        this.buffer.append(skippedFromDropped(dropped, this.buffer.nextKey()))
        this.scheduleFlush(LOG_RENDER_INTERVAL_MS)
    }

    private scheduleFlush(delayMs: number): void {
        if (this.flushTimer !== undefined || this.destroyed) return
        this.flushTimer = this.timers.setTimeout(() => {
            this.flushTimer = undefined
            this.flush()
        }, delayMs)
    }

    private flush(): void {
        if (this.destroyed) return
        const settled = this.buffer.judge(this.now)
        if (!settled) this.scheduleFlush(0)
        for (const listener of this.listeners) listener()
    }
}
