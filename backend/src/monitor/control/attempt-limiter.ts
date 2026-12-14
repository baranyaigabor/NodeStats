/** Counts attempts per key inside a fixed window and forgets old keys, so memory stays bounded. */
export class AttemptLimiter {
    private readonly windows = new Map<string, { count: number; resetAt: number }>()

    constructor(
        private readonly limit: number,
        private readonly windowMs: number,
        private readonly capacity: number,
        private readonly clock: () => number = Date.now,
    ) {}

    /** Registers one attempt and returns whether it is within the limit. */
    allow(key: string): boolean {
        const now = this.clock()
        const entry = this.windows.get(key)
        if (!entry || entry.resetAt <= now) {
            this.makeRoom(now)
            this.windows.set(key, { count: 1, resetAt: now + this.windowMs })
            return true
        }
        entry.count += 1
        return entry.count <= this.limit
    }

    private makeRoom(now: number): void {
        if (this.windows.size < this.capacity) return
        for (const [key, entry] of this.windows) if (entry.resetAt <= now) this.windows.delete(key)
        const oldest = this.windows.keys().next()
        if (this.windows.size >= this.capacity && !oldest.done) this.windows.delete(oldest.value)
    }
}
