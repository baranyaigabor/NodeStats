import { ApiError } from '@/lib/api/errors'

const POLL_INTERVAL_MS = 5000
const FALLBACK_MAX_MS = 60_000
const MAX_TIMER_MS = 2 ** 31 - 1
// The full tree and summary requests can share a server quota.
const accountCooldowns = new Map<string, number>()

export function createWorkspaceTreePoller<T>({
    account,
    visible,
    intervalMs = () => POLL_INTERVAL_MS,
    read,
    onTree,
    onError,
}: {
    account: string
    visible: () => boolean
    intervalMs?: () => number
    read: (signal: AbortSignal) => Promise<T>
    onTree: (tree: T) => void
    onError: (error: unknown) => void
}) {
    let timer: ReturnType<typeof setTimeout> | undefined
    let current: AbortController | undefined
    let nextPoll = 0
    let consecutiveLimits = 0
    let refreshQueued = false
    let stopped = false

    function schedule() {
        clearTimeout(timer)
        if (stopped || current || !visible()) return
        const now = Date.now()
        const cooldownUntil = accountCooldowns.get(account) ?? 0
        if (cooldownUntil && cooldownUntil <= now) accountCooldowns.delete(account)
        const delay = Math.max(nextPoll, cooldownUntil) - now
        if (delay <= 0) void poll()
        else timer = setTimeout(schedule, Math.min(delay, MAX_TIMER_MS))
    }

    async function poll() {
        current = new AbortController()
        const started = Date.now()
        let throttled = false
        try {
            const tree = await read(current.signal)
            if (stopped) return
            consecutiveLimits = 0
            if (!refreshQueued) onTree(tree)
        } catch (error) {
            if (stopped) return
            if (error instanceof ApiError && error.kind === 'rate-limited') {
                const fallback = Math.min(FALLBACK_MAX_MS, POLL_INTERVAL_MS * 2 ** consecutiveLimits)
                const retryMs = error.retryAfterMs ?? fallback * (0.75 + Math.random() * 0.25)
                const cooldownUntil = Date.now() + Math.max(1000, retryMs)
                accountCooldowns.set(account, Math.max(accountCooldowns.get(account) ?? 0, cooldownUntil))
                consecutiveLimits++
                throttled = true
            }
            onError(error)
        } finally {
            current = undefined
            nextPoll = refreshQueued || throttled ? 0 : started + intervalMs()
            refreshQueued = false
            schedule()
        }
    }

    return {
        updateVisibility() {
            if (visible() && !current) nextPoll = 0
            schedule()
        },
        refresh() {
            if (current) refreshQueued = true
            nextPoll = 0
            schedule()
        },
        stop() {
            stopped = true
            clearTimeout(timer)
            current?.abort()
        },
    }
}
