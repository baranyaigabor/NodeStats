const defaultReopenWindowMs = 300

/**
 * Prevents the click that dismissed the panel from immediately reopening it.
 *
 * A click on the tray icon blurs the panel first, which hides it, and only then delivers the click. Without the guard
 * the panel would flicker closed and open again instead of closing.
 *
 * @param {{ now?: () => number, windowMs?: number }} [options] Clock and suppression window in milliseconds.
 * @returns {{ markBlurHidden(): void, shouldOpen(): boolean }} The guard.
 */
function createToggleGuard({ now = Date.now, windowMs = defaultReopenWindowMs } = {}) {
    let hiddenAt = -Infinity
    return {
        markBlurHidden() {
            hiddenAt = now()
        },
        shouldOpen() {
            return now() - hiddenAt >= windowMs
        },
    }
}

module.exports = { createToggleGuard }
