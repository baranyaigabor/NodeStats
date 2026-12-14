import { setTimeout as sleep } from 'node:timers/promises'
import { newestSignInCode, spooledMessageCount } from './smtp-sink.mjs'

const REQUEST_TIMEOUT_MS = 15000
const CODE_POLL_INTERVAL_MS = 250
const CODE_POLL_ATTEMPTS = 40
const TEST_PASSWORD = 'Compat-check-password-2026!'
const ACCEPTED_REGISTRATION_STATUSES = [200, 422]

/**
 * Collects the cookies a response sets into one request header value.
 *
 * @param {Response} response the response that may set cookies
 * @returns {string} the cookie header value
 */
function cookiesOf(response) {
    return response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; ')
}

/**
 * Waits until the sink holds a sign-in code that arrived after `knownCount` messages.
 *
 * @param {string} spoolDirectory the sink spool directory
 * @param {string} address the recipient of the code
 * @param {number} knownCount how many messages existed before the code was requested
 * @returns {Promise<string>} the six digit code
 */
async function waitForSignInCode(spoolDirectory, address, knownCount) {
    for (let attempt = 0; attempt < CODE_POLL_ATTEMPTS; attempt++) {
        const code = newestSignInCode(spoolDirectory, address, knownCount)
        if (code) return code
        await sleep(CODE_POLL_INTERVAL_MS)
    }
    throw new Error(`No sign-in code arrived for ${address}`)
}

/**
 * A signed in account of one NodeStats server.
 *
 * @typedef {object} Session
 * @property {string} base the server origin, for example http://127.0.0.1:41130
 * @property {string} email the address of the account
 * @property {string} cookie the cookie header value that authenticates the account
 * @property {(path: string, options?: { method?: string, body?: unknown }) => Promise<Response>} request sends an authenticated request
 */

/**
 * Registers an account (an already registered address is signed in again) and signs it in through the
 * mandatory email second factor.
 *
 * @param {{ base: string, spoolDirectory: string, email: string, name?: string }} options the server, the mail sink and the account
 * @returns {Promise<Session>} the signed in session
 */
export async function createSession({ base, spoolDirectory, email, name = 'Compat Check' }) {
    const origin = new URL(base).origin
    const send = (path, { method = 'GET', body, cookie } = {}) =>
        fetch(base + path, {
            method,
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: {
                Origin: origin,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                ...(cookie ? { Cookie: cookie } : {}),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })

    const registration = await send('/api/auth/sign-up/email', {
        method: 'POST',
        body: { name, email, password: TEST_PASSWORD },
    })
    if (!ACCEPTED_REGISTRATION_STATUSES.includes(registration.status))
        throw new Error(`Sign-up failed with ${registration.status}`)
    const first = await send('/api/auth/sign-in/email', { method: 'POST', body: { email, password: TEST_PASSWORD } })
    if (!(await first.json()).twoFactorRedirect) throw new Error('The server did not ask for a second factor')
    const challenge = cookiesOf(first)
    const knownCount = spooledMessageCount(spoolDirectory)
    const sent = await send('/api/auth/two-factor/send-otp', { method: 'POST', body: {}, cookie: challenge })
    if (sent.status !== 200) throw new Error(`The code request failed with ${sent.status}`)
    const code = await waitForSignInCode(spoolDirectory, email, knownCount)
    const verified = await send('/api/auth/two-factor/verify-otp', {
        method: 'POST',
        body: { code },
        cookie: challenge,
    })
    if (verified.status !== 200) throw new Error(`The code was rejected with ${verified.status}`)
    return sessionWithCookie(base, email, cookiesOf(verified))
}

/**
 * Rebuilds a session from the cookie a former sign-in produced.
 *
 * @param {string} base the server origin
 * @param {string} email the address of the account
 * @param {string} cookie the cookie header value
 * @returns {Session} the session
 */
export function sessionWithCookie(base, email, cookie) {
    const origin = new URL(base).origin
    return {
        base,
        email,
        cookie,
        request: (path, { method = 'GET', body } = {}) =>
            fetch(base + path, {
                method,
                redirect: 'manual',
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                headers: {
                    Origin: origin,
                    Cookie: cookie,
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
    }
}

/**
 * Approves the pairing code an agent printed, which makes the node belong to the session account.
 *
 * @param {Session} session the signed in account
 * @param {string} code the pairing code of the agent
 * @returns {Promise<Response>} the approval response
 */
export function approvePairing(session, code) {
    return session.request('/api/monitor/pair/approve', { method: 'POST', body: { code } })
}

/**
 * Reads a JSON response and fails with the body when the status is not the expected one.
 *
 * @param {Response} response the response to read
 * @param {number} expectedStatus the status the caller requires
 * @returns {Promise<any>} the parsed body
 */
export async function expectJson(response, expectedStatus) {
    const text = await response.text()
    if (response.status !== expectedStatus)
        throw new Error(`Expected ${expectedStatus}, received ${response.status}: ${text.slice(0, 400)}`)
    return text ? JSON.parse(text) : null
}
