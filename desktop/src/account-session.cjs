const signInMessage = 'Log in to connect to your NodeStats account'
const defaultRecheckMs = 60_000
const defaultRetryMs = 10_000
const defaultGraceMs = 300_000
const defaultTimeoutMs = 10_000
const transientStatuses = new Set([408, 425, 429])

/**
 * Builds an error that tells the session that the server could not answer, as opposed to refusing the session.
 *
 * @param {string} message What went wrong, in terms a person can act on.
 * @param {unknown} [cause] The underlying failure.
 * @returns {Error & { transient: true }} An error flagged as transient.
 */
function unavailable(message, cause) {
    return Object.assign(new Error(message, { cause }), { transient: true })
}

/**
 * Whether an HTTP status says the server is temporarily unable to answer, not that it refused the session.
 *
 * @param {number} status The status of the session response.
 * @returns {boolean} `true` for server errors, timeouts and rate limits, `false` for every other refusal.
 */
function isTransientStatus(status) {
    return status >= 500 || transientStatuses.has(status)
}

/**
 * Creates the function that checks the stored session against the backend.
 *
 * A refusal of the session (401, 403, any other client error, an empty answer or an expired session) and an
 * unreadable stored token reject with a plain error. A network failure, a timeout, a server error and an answer that
 * is not JSON reject with an error flagged `transient`, because they say nothing about the session itself.
 *
 * @param {{
 *   apiUrl: string,
 *   readToken: () => Promise<string>,
 *   fetch: (url: string, init: object) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>,
 *   now?: () => number,
 *   timeoutMs?: number,
 * }} options The API origin, the reader of the stored token and the transport.
 * @returns {() => Promise<{ id: string, expiresAt: number }>} The verifier of the stored session.
 */
function createSessionVerifier({ apiUrl, readToken, fetch, now = Date.now, timeoutMs = defaultTimeoutMs }) {
    const url = apiUrl.replace(/\/$/, '') + '/auth/get-session'
    return async function verifySession() {
        const token = await readToken()
        let response
        try {
            response = await fetch(url, {
                headers: { Authorization: 'Bearer ' + token },
                credentials: 'omit',
                redirect: 'error',
                signal: AbortSignal.timeout(timeoutMs),
            })
        } catch (error) {
            throw unavailable('The NodeStats server could not be reached', error)
        }
        if (!response.ok) {
            const message = `The NodeStats server answered ${response.status}`
            throw isTransientStatus(response.status) ? unavailable(message) : new Error(signInMessage)
        }
        let data
        try {
            data = await response.json()
        } catch (error) {
            throw unavailable('The NodeStats server sent an unreadable answer', error)
        }
        const expiresAt = Date.parse(data?.session?.expiresAt)
        if (typeof data?.user?.id !== 'string' || !data.user.id || !(expiresAt > now())) throw new Error(signInMessage)
        return { id: data.user.id, expiresAt }
    }
}

/**
 * Creates the account session of the desktop shell.
 *
 * The shell re-verifies the stored session at most every `recheckMs`. A session the server refuses ends at once. When
 * the server only cannot answer (see `createSessionVerifier`), the last verified account stays in force for a bounded
 * grace period of `graceMs` counted from the last successful check and never beyond the expiry the server reported;
 * during that time the status is `stale` and the shell retries every `retryMs`. After the grace period, or when no
 * account was ever verified, the session ends the same way as a refusal. A failed check is remembered for `retryMs`
 * so a flood of requests cannot hammer an unreachable backend.
 *
 * `onSignedOut` receives the id of the account whose session just ended, `undefined` when no account was ever verified.
 * `onVerified` receives the id of the account each time a check of the server confirms the session, never while the
 * server cannot answer.
 *
 * @param {{
 *   verify: () => Promise<{ id: string, expiresAt: number }>,
 *   onSignedOut: (accountId: string | undefined) => void,
 *   onVerified?: (accountId: string) => void,
 *   recheckMs?: number,
 *   retryMs?: number,
 *   graceMs?: number,
 *   now?: () => number,
 *   schedule?: (callback: () => void, delayMs: number) => unknown,
 *   cancel?: (timer: unknown) => void,
 * }} options The verifier, the callback that ends the account, the timings and the clock.
 * @returns {{
 *   require: () => Promise<string>,
 *   invalidate: () => void,
 *   reset: () => void,
 *   status: () => 'verified' | 'stale' | 'signed-out',
 * }} The session: `require` resolves the verified account id or rejects when the shell cannot vouch for an account.
 */
function createAccountSession({
    verify,
    onSignedOut,
    onVerified,
    recheckMs = defaultRecheckMs,
    retryMs = defaultRetryMs,
    graceMs = defaultGraceMs,
    now = Date.now,
    schedule = setTimeout,
    cancel = clearTimeout,
}) {
    let known
    let validation
    let timer
    let failedAt
    let status = 'signed-out'

    function graceEnd() {
        return Math.min(known.verifiedAt + graceMs, known.expiresAt)
    }

    async function checkOnce(check) {
        try {
            const identity = await verify()
            known = { id: identity.id, expiresAt: identity.expiresAt, verifiedAt: now() }
            status = 'verified'
            check.until = Math.min(identity.expiresAt, now() + recheckMs)
        } catch (error) {
            if (error?.transient !== true || !known || now() >= graceEnd()) throw error
            status = 'stale'
            check.until = Math.min(graceEnd(), now() + retryMs)
        }
        return known.id
    }

    function startCheck() {
        const check = { until: Infinity }
        check.result = checkOnce(check)
        return check
    }

    function reset() {
        known = undefined
        validation = undefined
        failedAt = undefined
        status = 'signed-out'
        cancel(timer)
    }

    function signOut() {
        const ended = known?.id
        reset()
        onSignedOut(ended)
        failedAt = now()
    }

    async function requireAccount() {
        if (failedAt !== undefined && now() - failedAt < retryMs) throw new Error(signInMessage)
        if (validation && validation.until <= now()) validation = undefined
        const check = (validation ??= startCheck())
        let id
        try {
            id = await check.result
            if (validation !== check) throw new Error(signInMessage)
            cancel(timer)
            timer = schedule(() => {
                validation = undefined
                void requireAccount().catch(() => undefined)
            }, check.until - now())
        } catch {
            if (validation === check) signOut()
            throw new Error(signInMessage)
        }
        if (status === 'verified' && !check.announced) {
            check.announced = true
            onVerified?.(id)
        }
        return id
    }

    function invalidate() {
        validation = undefined
        known = undefined
        failedAt = undefined
    }

    return { require: requireAccount, invalidate, reset, status: () => status }
}

module.exports = { createAccountSession, createSessionVerifier, isTransientStatus }
