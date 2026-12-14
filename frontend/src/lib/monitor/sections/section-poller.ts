/**
 * Framework free poller behind the section hooks. It reads a resource, schedules the next read from the answer,
 * keeps the last good answer when a refresh fails and does nothing at all while it is stopped, so a hidden tab
 * or a disabled panel costs no request. It is a plain subscribable store, which makes it usable with
 * `useSyncExternalStore` and testable with fake timers.
 * @module
 */
import { backoffDelayMs } from './section-freshness'

/** Last successful read of a polled resource. */
export interface PollSuccess<Value> {
    readonly value: Value
    /** Time the answer arrived, in epoch milliseconds. */
    readonly fetchedAt: number
    /** Delay that was scheduled after the answer. */
    readonly delayMs: number
}

/** What a polled resource is showing. */
export type PollState<Value> =
    | { readonly status: 'loading' }
    | { readonly status: 'ready'; readonly last: PollSuccess<Value>; readonly failure?: string }
    | { readonly status: 'error'; readonly message: string }

/** Timer functions of the poller. Tests replace them with fakes. */
export interface PollTimers {
    setTimer(callback: () => void, delayMs: number): unknown
    clearTimer(handle: unknown): void
}

/** Configuration of a poller. */
export interface PollerOptions<Value> {
    /** Reads the resource once. It must honor the abort signal. */
    load(signal: AbortSignal): Promise<Value>
    /** Delay until the next read after a successful answer. */
    nextDelayMs(value: Value): number
    /** Delay of a healthy read, the base of the backoff after failures. */
    baseDelayMs(): number
    /** Clock in epoch milliseconds. */
    now?: () => number
    timers?: PollTimers
}

/** A subscribable store that polls one resource while it is started. */
export interface Poller<Value> {
    /** Starts polling with an immediate read. Starting a running poller does nothing. */
    start(): void
    /** Cancels the running read and the scheduled one. The last answer is kept. */
    stop(): void
    subscribe(listener: () => void): () => void
    getSnapshot(): PollState<Value>
}

const LOADING: PollState<never> = { status: 'loading' }

const DEFAULT_TIMERS: PollTimers = {
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Whether two scopes name the same resource. A scope is the list of values that identify a polled resource:
 * transport, account, node and section. A different scope always gets a new poller.
 * @param left First scope.
 * @param right Second scope.
 */
export function sameScope(left: readonly unknown[], right: readonly unknown[]): boolean {
    return left.length === right.length && left.every((part, index) => Object.is(part, right[index]))
}

/**
 * Message shown for a failed read.
 * @param cause Whatever the read threw.
 */
export function failureMessage(cause: unknown): string {
    return cause instanceof Error && cause.message ? cause.message : 'Could not load this section.'
}

/**
 * Creates a stopped poller. The poller starts in the `loading` state and keeps the last good answer across
 * failures and across stop and start, so a panel does not flash empty when the tab comes back.
 * @param options What to read and how long to wait.
 */
export function createPoller<Value>(options: PollerOptions<Value>): Poller<Value> {
    const timers = options.timers ?? DEFAULT_TIMERS
    const now = options.now ?? Date.now
    const listeners = new Set<() => void>()
    let state: PollState<Value> = LOADING
    let running = false
    let controller: AbortController | undefined
    let timer: unknown
    let failures = 0

    function publish(next: PollState<Value>) {
        state = next
        listeners.forEach((listener) => listener())
    }

    function schedule(delayMs: number) {
        timer = timers.setTimer(() => void refresh(), delayMs)
    }

    function succeed(value: Value) {
        failures = 0
        const delayMs = options.nextDelayMs(value)
        publish({ status: 'ready', last: { value, fetchedAt: now(), delayMs } })
        schedule(delayMs)
    }

    function fail(cause: unknown) {
        failures += 1
        const message = failureMessage(cause)
        publish(state.status === 'ready' ? { ...state, failure: message } : { status: 'error', message })
        schedule(backoffDelayMs(options.baseDelayMs(), failures))
    }

    async function refresh() {
        const current = new AbortController()
        controller = current
        try {
            const value = await options.load(current.signal)
            if (!current.signal.aborted) succeed(value)
        } catch (cause) {
            if (!current.signal.aborted) fail(cause)
        }
    }

    return {
        start() {
            if (running) return
            running = true
            void refresh()
        },
        stop() {
            running = false
            controller?.abort()
            if (timer !== undefined) timers.clearTimer(timer)
            timer = undefined
        },
        subscribe(listener) {
            listeners.add(listener)
            return () => {
                listeners.delete(listener)
            }
        },
        getSnapshot: () => state,
    }
}
