import type { MessageEvent } from '@nestjs/common'
import { Observable, type Subscriber } from 'rxjs'
import type { LogStreamEvent } from '@fullstack-starter/shared'
import type { LogSubscriber } from './log-stream.js'

/** Time a connection may stay without a reader before the browser counts as gone. */
const UNATTACHED_TIMEOUT_MS = 5_000

/** Reports how many bytes of the response the socket has not written yet. */
export type BacklogProbe = () => number

function toMessageEvent(event: LogStreamEvent): MessageEvent {
    return {
        id: String(event.id),
        type: event.type,
        data: event.data,
        ...(event.type === 'open' ? { retry: event.data.retryMs } : {}),
    }
}

/**
 * Adapts a log stream subscriber to the `Observable` that Nest turns into a server-sent event response. The
 * events that arrive before Nest subscribes are kept, and a connection nobody reads is released after a short
 * time, because Nest never subscribes when the browser left while the request was still being admitted.
 */
export class SseSubscriber implements LogSubscriber {
    readonly events: Observable<MessageEvent>
    private observer?: Subscriber<MessageEvent>
    private pending: MessageEvent[] = []
    private finished = false
    private release: () => void = () => undefined
    private readonly timer: NodeJS.Timeout

    /**
     * @param probe Reports the unwritten bytes of the response.
     * @param onGone Called once when the browser disconnects or was never attached.
     */
    constructor(
        private readonly probe: BacklogProbe,
        onGone: () => void,
    ) {
        this.release = onGone
        this.timer = setTimeout(() => this.gone(), UNATTACHED_TIMEOUT_MS).unref()
        this.events = new Observable<MessageEvent>((observer) => {
            clearTimeout(this.timer)
            this.observer = observer
            for (const event of this.pending.splice(0)) observer.next(event)
            if (this.finished) observer.complete()
            return () => this.gone()
        })
    }

    deliver(event: LogStreamEvent): void {
        if (this.finished) return
        const message = toMessageEvent(event)
        if (this.observer) this.observer.next(message)
        else this.pending.push(message)
    }

    backlogBytes(): number {
        return this.probe()
    }

    close(): void {
        if (this.finished) return
        this.finished = true
        this.observer?.complete()
    }

    private gone(): void {
        clearTimeout(this.timer)
        this.finished = true
        const release = this.release
        this.release = () => undefined
        release()
    }
}
