/** A token bucket on a caller supplied clock, so tests and the stream tick decide what time it is. */
export class TokenBucket {
    private tokens: number
    private refilledAt: number

    /**
     * @param ratePerSecond Tokens added per second.
     * @param burst Most tokens the bucket holds, which is also its initial content.
     * @param now The creation time in epoch milliseconds.
     */
    constructor(
        private readonly ratePerSecond: number,
        private readonly burst: number,
        now: number,
    ) {
        this.tokens = burst
        this.refilledAt = now
    }

    /**
     * Takes tokens when all of them are available.
     *
     * @param amount Number of tokens.
     * @param now The current time in epoch milliseconds.
     * @returns `true` when the tokens were taken, `false` when the budget is used up.
     */
    take(amount: number, now: number): boolean {
        const elapsed = Math.max(0, now - this.refilledAt)
        this.tokens = Math.min(this.burst, this.tokens + (elapsed / 1000) * this.ratePerSecond)
        this.refilledAt = Math.max(this.refilledAt, now)
        if (this.tokens < amount) return false
        this.tokens -= amount
        return true
    }
}
