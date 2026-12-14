import type { LogStreamEvent } from '@fullstack-starter/shared'

type Entry = { event: LogStreamEvent; bytes: number }

/** The events a browser can still replay after a reconnect, bounded by count and by bytes. */
export class EventRing {
    private entries: Entry[] = []
    private bytes = 0

    constructor(
        private readonly maxEvents: number,
        private readonly maxBytes: number,
    ) {}

    /**
     * Keeps one event and drops the oldest ones when a bound is exceeded.
     *
     * @param event The event.
     * @param bytes Its serialized size.
     */
    push(event: LogStreamEvent, bytes: number): void {
        this.entries.push({ event, bytes })
        this.bytes += bytes
        while (this.entries.length > 1 && (this.entries.length > this.maxEvents || this.bytes > this.maxBytes)) {
            this.bytes -= this.entries.shift()?.bytes ?? 0
        }
    }

    /**
     * The events after a sequence.
     *
     * @param sequence The last sequence the browser saw.
     * @returns The kept events after it, and the number of sequences between them and `sequence` that are gone.
     */
    since(sequence: number): { events: LogStreamEvent[]; missed: number } {
        const events = this.entries.filter(({ event }) => event.id > sequence).map(({ event }) => event)
        const first = events[0]
        return { events, missed: first ? Math.max(0, first.id - sequence - 1) : 0 }
    }
}
