const encoder = new TextEncoder()

/**
 * A clock that runs timers only when the test says so.
 *
 * @returns Timer functions for the feed client and the controls of the test.
 */
export function createFakeClock() {
    let now = 0
    let next = 1
    const timers = new Map()
    const flush = async () => {
        for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve))
    }
    return {
        timers: {
            setTimeout(callback, ms) {
                const id = next++
                timers.set(id, { at: now + ms, callback })
                return id
            },
            clearTimeout(id) {
                timers.delete(id)
            },
        },
        now: () => now,
        pending: () => timers.size,
        flush,
        async advance(ms) {
            const target = now + ms
            for (;;) {
                const due = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= target)
                    .sort((a, b) => a[1].at - b[1].at)[0]
                if (!due) break
                timers.delete(due[0])
                now = Math.max(now, due[1].at)
                due[1].callback()
                await flush()
            }
            now = target
            await flush()
        },
    }
}

/**
 * A server that speaks the summary feed. Each call of `connect` becomes a connection the test can write frames to.
 *
 * @param {new (message: string, status?: number, retryAfterMs?: number) => Error} UnavailableError Refusal error of the client under test.
 * @returns The `connect` function for the client and the controls of the test.
 */
export function createFakeFeedServer(UnavailableError) {
    const connections = []
    const script = []
    return {
        connections,
        script,
        connect(signal) {
            const rule = script.shift()
            if (rule) return rule(signal)
            const queue = []
            let waiting
            let closed = false
            const connection = {
                aborted: false,
                cancelled: false,
                send(event) {
                    this.raw(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
                },
                raw(text) {
                    if (waiting) waiting.resolve({ done: false, value: encoder.encode(text) })
                    else queue.push(text)
                    waiting = undefined
                },
                close() {
                    closed = true
                    waiting?.resolve({ done: true })
                    waiting = undefined
                },
            }
            signal.addEventListener('abort', () => {
                connection.aborted = true
                waiting?.reject(new DOMException('aborted', 'AbortError'))
                waiting = undefined
            })
            connections.push(connection)
            return Promise.resolve({
                getReader: () => ({
                    read() {
                        if (connection.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
                        if (queue.length) return Promise.resolve({ done: false, value: encoder.encode(queue.shift()) })
                        if (closed) return Promise.resolve({ done: true })
                        return new Promise((resolve, reject) => {
                            waiting = { resolve, reject }
                        })
                    },
                    cancel() {
                        connection.cancelled = true
                        return Promise.resolve()
                    },
                }),
            })
        },
        refuse: (status, retryAfterMs) => () => Promise.reject(new UnavailableError('refused', status, retryAfterMs)),
        fail: () => () => Promise.reject(new TypeError('network down')),
    }
}
