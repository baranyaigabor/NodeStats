import type { DetailNotice, PanelDetails } from '@fullstack-starter/shared/workspace-panel'

export const PANEL_DETAILS_REFRESH_MS = 3000
export const PANEL_NOTICE_MS = 8000

const loadFailed: Pick<PanelDetails, 'status' | 'message'> = {
    status: 'unavailable',
    message: 'Could not load details.',
}

/** Collaborators of a details session, injectable so the lifecycle can be tested without timers or a network. */
export interface DetailsSessionOptions {
    /** Reads the current details of a node. Must stop work when the signal aborts. */
    load(nodeId: string, signal: AbortSignal): Promise<PanelDetails>
    /** Hands the details to the quick panel. */
    publish(details: PanelDetails): void
    /** Delay between two reads while the card stays open. */
    intervalMs?: number
    now?: () => number
    setTimer?: (callback: () => void, delayMs: number) => unknown
    clearTimer?: (handle: unknown) => void
}

/** The single open card of the quick panel and the requests that serve it. */
export interface DetailsSession {
    /** Starts serving a card, replacing any previous one. `null` stops all work. */
    open(nodeId: string | null): void
    /** Runs a user action for the open card, then refreshes the details and shows its outcome. */
    run(nodeId: string, action: (signal: AbortSignal) => Promise<DetailNotice>): Promise<void>
    /** Aborts requests and timers and forgets the card. Safe to call repeatedly. */
    stop(): void
    /** Id of the node that is served, or `null` while idle. */
    activeNode(): string | null
}

/**
 * Serves the details of the open quick panel card.
 *
 * A read starts when a card opens and repeats at a fixed delay while it stays open. Closing the card, hiding the
 * panel or replacing the card aborts the pending request and cancels the timer, so a closed panel makes no requests.
 * Results that belong to an older card or an older read are dropped.
 *
 * @param options Collaborators of the session.
 * @returns The session controller.
 */
export function createDetailsSession(options: DetailsSessionOptions): DetailsSession {
    const interval = options.intervalMs ?? PANEL_DETAILS_REFRESH_MS
    const now = options.now ?? Date.now
    const setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    let node: string | null = null
    let controller: AbortController | null = null
    let timer: unknown
    let token = 0
    let latest: PanelDetails | null = null
    let acting = false
    let notice: { value: DetailNotice; until: number } | null = null

    function emit(details: PanelDetails) {
        const decorated: PanelDetails = { ...details }
        if (acting) decorated.busy = true
        if (notice && notice.until > now()) decorated.notice = notice.value
        else notice = null
        options.publish(decorated)
    }

    async function read(current: AbortController, id: string) {
        const mine = ++token
        clearTimer(timer)
        let details: PanelDetails
        try {
            details = await options.load(id, current.signal)
        } catch {
            details = { nodeId: id, ...loadFailed }
        }
        if (current.signal.aborted || mine !== token) return
        latest = details
        emit(details)
        timer = setTimer(() => void read(current, id), interval)
    }

    function stop() {
        controller?.abort()
        controller = null
        clearTimer(timer)
        token++
        node = null
        latest = null
        acting = false
        notice = null
    }

    function open(nodeId: string | null) {
        stop()
        if (nodeId === null) return
        node = nodeId
        controller = new AbortController()
        void read(controller, nodeId)
    }

    async function run(nodeId: string, action: (signal: AbortSignal) => Promise<DetailNotice>) {
        const current = controller
        if (!current || node !== nodeId || acting) return
        acting = true
        if (latest) emit(latest)
        try {
            notice = { value: await action(current.signal), until: now() + PANEL_NOTICE_MS }
        } catch (error) {
            const message = (error as { message?: unknown } | null)?.message
            const text = typeof message === 'string' && message ? message : 'The action failed.'
            notice = { value: { tone: 'error', text }, until: now() + PANEL_NOTICE_MS }
        } finally {
            acting = false
        }
        if (current.signal.aborted) return
        await read(current, nodeId)
    }

    return { open, run, stop, activeNode: () => node }
}
