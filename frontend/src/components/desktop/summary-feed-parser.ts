/** One dispatched Server-Sent Event. */
export type SseMessage = { event: string; data: string }

/** Largest amount of unfinished text the parser keeps, so a misbehaving server cannot grow the memory of the app. */
export const SSE_MAX_PENDING_CHARS = 4 * 1024 * 1024

/**
 * Splits a Server-Sent Events text stream into messages. Comment lines, ids and retry hints are skipped because the
 * summary feed carries its sequence and its end inside the data.
 *
 * @param onMessage Called once for every complete message, in order.
 * @param maxPending Largest unfinished message accepted before the parser throws.
 * @returns The parser. `push` accepts the next decoded chunk of any size.
 */
export function createSseParser(onMessage: (message: SseMessage) => void, maxPending = SSE_MAX_PENDING_CHARS) {
    let buffer = ''

    const dispatch = (block: string) => {
        let event = 'message'
        const data: string[] = []
        for (const line of block.split('\n')) {
            if (line === '' || line.startsWith(':')) continue
            const colon = line.indexOf(':')
            const field = colon === -1 ? line : line.slice(0, colon)
            const raw = colon === -1 ? '' : line.slice(colon + 1)
            const value = raw.startsWith(' ') ? raw.slice(1) : raw
            if (field === 'event') event = value
            else if (field === 'data') data.push(value)
        }
        if (data.length > 0) onMessage({ event, data: data.join('\n') })
    }

    return {
        /**
         * Adds decoded text and dispatches every message it completes.
         *
         * @param chunk Next piece of the stream.
         * @throws Error When the unfinished part grows beyond the limit.
         */
        push(chunk: string) {
            buffer += chunk
            const held = buffer.endsWith('\r') ? '\r' : ''
            const complete = buffer.slice(0, buffer.length - held.length).replace(/\r\n?/g, '\n')
            const blocks = complete.split('\n\n')
            buffer = (blocks.pop() ?? '') + held
            for (const block of blocks) dispatch(block)
            if (buffer.length > maxPending) throw new Error('The event stream sent a message that is too large.')
        },
    }
}
