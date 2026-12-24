import type { InboxAlert } from './alert-inbox'

/** Longest wait for the desktop to attach local evidence before the alert is recorded without it. */
export const LOCAL_EVIDENCE_TIMEOUT_MS = 500

/**
 * Lets the desktop add `data.evidence` to local alert transitions, but never holds an alert back for long.
 * The alerts are returned unchanged when there is no bridge, the bridge fails or times out, or its answer does not
 * match the alerts it was given (same order, same node, rule and time).
 * @param alerts Transitions from the local evaluator.
 * @param attach Desktop bridge that attaches evidence, when the desktop provides one.
 * @param timeoutMs Longest wait in milliseconds.
 */
export async function withLocalAlertEvidence<T extends InboxAlert>(
    alerts: readonly T[],
    attach: ((alerts: T[]) => Promise<(T | InboxAlert)[]>) | undefined,
    timeoutMs = LOCAL_EVIDENCE_TIMEOUT_MS,
): Promise<T[]> {
    if (!attach || !alerts.length) return [...alerts]
    const original = [...alerts]
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<T[]>((resolve) => {
        timer = setTimeout(() => resolve(original), timeoutMs)
    })
    try {
        const answer = Promise.resolve()
            .then(() => attach(original))
            .then((result) => result as T[])
            .catch(() => original)
        const result = await Promise.race([answer, timeout])
        const matches =
            Array.isArray(result) &&
            result.length === original.length &&
            result.every(
                (alert, index) =>
                    alert?.id === original[index].id &&
                    alert.rule === original[index].rule &&
                    alert.at === original[index].at &&
                    alert.status === original[index].status,
            )
        return matches ? result : original
    } finally {
        clearTimeout(timer)
    }
}
