/**
 * Contracts between the log stream session and the transport that carries it.
 * @module
 */
import type { LogStreamEndReason } from '@fullstack-starter/shared'

/** The part of a response body the session reads. */
export interface StreamBody {
    getReader(): {
        read(): Promise<{ done: boolean; value?: Uint8Array }>
        cancel(): Promise<void>
    }
}

/** What identifies the stream a request opens or resumes. */
export interface StreamQuery {
    readonly target?: string
    readonly streamId?: string
    readonly windowSeconds?: number
    readonly tail?: number
}

/** One request for the event stream of a node. */
export interface StreamRequest {
    readonly nodeId: string
    readonly query: StreamQuery
    /** Sequence of the last event received, sent as `Last-Event-ID` when resuming. */
    readonly lastEventId?: number
    readonly signal: AbortSignal
}

/** Carries the stream over the network. */
export interface LogStreamTransport {
    /**
     * Opens the event stream.
     * @throws {LogStreamRefusal} When the server answers with an error status.
     */
    open(request: StreamRequest): Promise<StreamBody>
    /** Ends a stream on the server at once. It never throws. */
    cancel(nodeId: string, streamId: string): Promise<void>
}

/** The server refused to open or resume a stream. `code` is the stable error code of the answer, if any. */
export class LogStreamRefusal extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code?: string,
        readonly retryAfterMs?: number,
    ) {
        super(message)
        this.name = 'LogStreamRefusal'
    }
}

/**
 * Whether an error is a {@link LogStreamRefusal}. It checks the shape and not only the class, so a refusal still
 * counts after hot reloading has loaded the module twice.
 * @param error Anything that was thrown.
 */
export function isLogStreamRefusal(error: unknown): error is LogStreamRefusal {
    return (
        error instanceof Error &&
        error.name === 'LogStreamRefusal' &&
        typeof (error as Partial<LogStreamRefusal>).status === 'number'
    )
}

/** Reasons a stream ends in the view: the ones of the server plus the ones the viewer finds out itself. */
export type ViewerEndReason = LogStreamEndReason | 'gone' | 'stopped'

/** How a stream ended. */
export interface StreamEnd {
    readonly reason: ViewerEndReason
    readonly message?: string
}

/** Why a stream could not be opened or kept. */
export interface StreamFailure {
    readonly code: string
    readonly message: string
    readonly status?: number
}

/** What the connection is doing. */
export type StreamStatus =
    | { readonly phase: 'idle' }
    | { readonly phase: 'connecting' }
    | {
          readonly phase: 'live'
          readonly streamId: string
          readonly windowEndsAt: number
          readonly resumed: boolean
      }
    | {
          readonly phase: 'reconnecting'
          readonly attempt: number
          readonly retryAt: number
          readonly streamId?: string
          readonly windowEndsAt?: number
      }
    | { readonly phase: 'ended'; readonly end: StreamEnd; readonly windowEndsAt?: number }
    | { readonly phase: 'failed'; readonly failure: StreamFailure }
