/**
 * Parser of a server-sent event stream. It keeps the `id` and `retry` fields that the log stream needs to resume
 * after a reconnect, and it bounds the unfinished text it holds.
 * @module
 */
import { LOG_EVENT_MAX_PENDING_CHARS } from './log-limits'

/** One dispatched server-sent event. */
export interface EventFrame {
    readonly event: string
    readonly data: string
    readonly id?: string
    readonly retry?: number
}

/** Receives the events in order. */
export type FrameHandler = (frame: EventFrame) => void

const RETRY_PATTERN = /^\d{1,9}$/

function parseBlock(block: string): EventFrame | undefined {
    let event = 'message'
    let id: string | undefined
    let retry: number | undefined
    const data: string[] = []
    for (const line of block.split('\n')) {
        if (line === '' || line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon === -1 ? line : line.slice(0, colon)
        const raw = colon === -1 ? '' : line.slice(colon + 1)
        const value = raw.startsWith(' ') ? raw.slice(1) : raw
        if (field === 'event') event = value
        else if (field === 'data') data.push(value)
        else if (field === 'id' && !value.includes('\0')) id = value
        else if (field === 'retry' && RETRY_PATTERN.test(value)) retry = Number(value)
    }
    return data.length > 0 ? { event, data: data.join('\n'), id, retry } : undefined
}

/**
 * Creates a parser that splits decoded text into events.
 * @param onFrame Called once for every complete event that carries data, in order.
 * @param maxPending Largest unfinished text accepted before the parser throws.
 * @returns An object whose `push` accepts the next decoded chunk of any size.
 */
export function createEventParser(onFrame: FrameHandler, maxPending = LOG_EVENT_MAX_PENDING_CHARS) {
    let buffer = ''
    return {
        /**
         * Adds decoded text and dispatches every event it completes.
         * @param chunk Next piece of the stream.
         * @throws Error When the unfinished part grows beyond the limit.
         */
        push(chunk: string): void {
            buffer += chunk
            const held = buffer.endsWith('\r') ? '\r' : ''
            const complete = buffer.slice(0, buffer.length - held.length).replace(/\r\n?/g, '\n')
            const blocks = complete.split('\n\n')
            buffer = (blocks.pop() ?? '') + held
            for (const block of blocks) {
                const frame = parseBlock(block)
                if (frame) onFrame(frame)
            }
            if (buffer.length > maxPending) throw new Error('The event stream sent an event that is too large.')
        },
    }
}
