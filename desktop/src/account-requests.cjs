/**
 * @typedef {{ user: string, enabled: boolean, taskManagement: boolean, workloadManagement: boolean }} CollectorRequest
 */

/**
 * Creates the memory of the account requests that a sign-out of the shell undoes.
 *
 * Ending the session of the shell unpairs the account collector and switches the local workload management off. The
 * renderer is not told, so it keeps the signed in state and sends no new request when the same account is back. This
 * memory keeps the last valid request of each kind and plays it again when the server verifies the same account after
 * the session ended. Failed retries during the outage end the session again without an account and keep the pending
 * replay. A request of a kind that arrives while the replay runs wins over the replay of that kind, because
 * the replay reads the memory again before it acts. A different account, a login and a logout forget everything.
 *
 * @param {{
 *   pairCollector: (request: CollectorRequest) => Promise<unknown>,
 *   setLocalWorkloadManagement: (enabled: boolean) => void,
 *   onError?: (error: unknown) => void,
 * }} options The two actions of the shell that the replay performs, and the reporter of their failures.
 * @returns {{
 *   rememberCollector: (request: CollectorRequest | null) => void,
 *   rememberLocalWorkloadManagement: (account: string | null) => void,
 *   signedOut: (account: string | undefined) => void,
 *   verified: (account: string) => Promise<void>,
 *   forget: () => void,
 * }} The memory: `rememberCollector` and `rememberLocalWorkloadManagement` take the valid request (`null` turns the
 * feature off), `signedOut` and `verified` follow the account session, and `verified` resolves after the replay.
 */
function createAccountRequests({ pairCollector, setLocalWorkloadManagement, onError = () => undefined }) {
    let collector
    let workloadAccount
    let ended

    function forget() {
        collector = undefined
        workloadAccount = undefined
        ended = undefined
    }

    async function replay(account) {
        if (collector?.user === account) await pairCollector(collector)
        if (workloadAccount === account) setLocalWorkloadManagement(true)
    }

    return {
        rememberCollector(request) {
            collector = request === null ? undefined : { ...request }
        },
        rememberLocalWorkloadManagement(account) {
            workloadAccount = account ?? undefined
        },
        signedOut(account) {
            ended = account ?? ended
        },
        async verified(account) {
            if (ended === undefined) return
            const endedAccount = ended
            ended = undefined
            if (endedAccount !== account) {
                forget()
                return
            }
            try {
                await replay(account)
            } catch (error) {
                onError(error)
            }
        },
        forget,
    }
}

module.exports = { createAccountRequests }
