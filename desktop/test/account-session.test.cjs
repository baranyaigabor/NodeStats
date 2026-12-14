/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAccountSession, createSessionVerifier, isTransientStatus } = require('../src/account-session.cjs')

const minute = 60_000
const hour = 60 * minute
const signInMessage = 'Log in to connect to your NodeStats account'

const flush = () => new Promise((resolve) => setImmediate(resolve))

function fakeClock() {
    let time = 1_000_000
    const timers = new Set()
    return {
        now: () => time,
        schedule(callback, delayMs) {
            const timer = { at: time + delayMs, callback }
            timers.add(timer)
            return timer
        },
        cancel: (timer) => timers.delete(timer),
        jump(ms) {
            time += ms
        },
        pending: () => timers.size,
        async advance(ms) {
            const target = time + ms
            for (let fired = 0; ; fired++) {
                const due = [...timers].sort((a, b) => a.at - b.at).find((timer) => timer.at <= target)
                if (!due) break
                assert.ok(fired < 1_000, 'a timer keeps rescheduling itself without time passing')
                timers.delete(due)
                time = Math.max(time, due.at)
                due.callback()
                await flush()
            }
            time = target
        },
    }
}

function scriptedBackend(clock) {
    const calls = []
    let answer = { id: 'alice', expiresAt: clock.now() + hour }
    return {
        calls,
        verify: async () => {
            calls.push(clock.now())
            if (answer instanceof Error) throw answer
            return answer
        },
        accept: (expiresAt = clock.now() + hour) => {
            answer = { id: 'alice', expiresAt }
        },
        refuse: () => {
            answer = new Error(signInMessage)
        },
        unreachable: () => {
            answer = Object.assign(new Error('The NodeStats server could not be reached'), { transient: true })
        },
    }
}

function createSession(overrides = {}) {
    const clock = fakeClock()
    const backend = scriptedBackend(clock)
    const signedOut = []
    const endedAccounts = []
    const session = createAccountSession({
        verify: backend.verify,
        onSignedOut: (account) => {
            signedOut.push(clock.now())
            endedAccounts.push(account)
        },
        now: clock.now,
        schedule: clock.schedule,
        cancel: clock.cancel,
        ...overrides,
    })
    return { clock, backend, signedOut, endedAccounts, session }
}

test('a verified account is reused until the recheck interval and checked again afterwards', async () => {
    const { clock, backend, session } = createSession()
    assert.equal(await session.require(), 'alice')
    assert.equal(await session.require(), 'alice')
    assert.equal(backend.calls.length, 1)
    assert.equal(session.status(), 'verified')
    await clock.advance(minute)
    assert.equal(backend.calls.length, 2)
    assert.equal(session.status(), 'verified')
})

test('concurrent callers share one check', async () => {
    const { backend, session } = createSession()
    const accounts = await Promise.all(Array.from({ length: 5 }, () => session.require()))
    assert.deepEqual(accounts, Array(5).fill('alice'))
    assert.equal(backend.calls.length, 1)
})

test('a refused session ends the account at once and a retry waits for the backoff', async () => {
    const { clock, backend, signedOut, session } = createSession()
    await session.require()
    backend.refuse()
    await clock.advance(minute)
    assert.equal(signedOut.length, 1)
    assert.equal(session.status(), 'signed-out')
    const checks = backend.calls.length
    await assert.rejects(session.require(), { message: signInMessage })
    assert.equal(backend.calls.length, checks)
    backend.accept()
    await clock.advance(10_000)
    assert.equal(await session.require(), 'alice')
    assert.equal(session.status(), 'verified')
})

test('a transient failure keeps the account during the grace period and reports it as stale', async () => {
    const { clock, backend, signedOut, session } = createSession()
    await session.require()
    backend.unreachable()
    await clock.advance(minute)
    assert.equal(session.status(), 'stale')
    assert.equal(await session.require(), 'alice')
    await clock.advance(30_000)
    assert.equal(session.status(), 'stale')
    assert.equal(await session.require(), 'alice')
    assert.deepEqual(signedOut, [])
    assert.ok(backend.calls.length >= 4)
})

test('the account recovers on the first check that succeeds again', async () => {
    const { clock, backend, signedOut, session } = createSession()
    await session.require()
    backend.unreachable()
    await clock.advance(2 * minute)
    assert.equal(session.status(), 'stale')
    backend.accept()
    await clock.advance(10_000)
    assert.equal(session.status(), 'verified')
    assert.equal(await session.require(), 'alice')
    assert.deepEqual(signedOut, [])
})

test('the grace period counts from the last success and ends the account after five minutes', async () => {
    const { clock, backend, signedOut, session } = createSession()
    const start = clock.now()
    await session.require()
    backend.unreachable()
    await clock.advance(299_000)
    assert.equal(session.status(), 'stale')
    assert.deepEqual(signedOut, [])
    await clock.advance(1_000)
    assert.deepEqual(signedOut, [start + 300_000])
    assert.equal(session.status(), 'signed-out')
    await assert.rejects(session.require(), { message: signInMessage })
})

test('the grace period never outlives the expiry the server reported', async () => {
    const { clock, backend, signedOut, session } = createSession()
    const start = clock.now()
    backend.accept(start + 2 * minute)
    await session.require()
    backend.unreachable()
    await clock.advance(2 * minute - 1_000)
    assert.equal(session.status(), 'stale')
    await clock.advance(1_000)
    assert.deepEqual(signedOut, [start + 2 * minute])
})

test('an account that was never verified is not vouched for when the backend is unreachable', async () => {
    const { backend, signedOut, session } = createSession()
    backend.unreachable()
    await assert.rejects(session.require(), { message: signInMessage })
    assert.equal(signedOut.length, 1)
    assert.equal(session.status(), 'signed-out')
})

test('invalidating the session drops the grace period so a new login must prove itself', async () => {
    const { backend, signedOut, session } = createSession()
    await session.require()
    session.invalidate()
    backend.unreachable()
    await assert.rejects(session.require(), { message: signInMessage })
    assert.equal(signedOut.length, 1)
})

test('resetting the session forgets the account and stops the recheck timer', async () => {
    const { clock, backend, signedOut, session } = createSession()
    await session.require()
    session.reset()
    assert.equal(session.status(), 'signed-out')
    assert.equal(clock.pending(), 0)
    await clock.advance(2 * minute)
    assert.equal(backend.calls.length, 1)
    assert.deepEqual(signedOut, [])
})

test('a check that finishes after the session was invalidated does not vouch for the account', async () => {
    const clock = fakeClock()
    const signedOut = []
    let finish
    const session = createAccountSession({
        verify: () => new Promise((resolve) => (finish = resolve)),
        onSignedOut: () => signedOut.push(true),
        now: clock.now,
        schedule: clock.schedule,
        cancel: clock.cancel,
    })
    const pending = session.require()
    session.invalidate()
    finish({ id: 'alice', expiresAt: clock.now() + hour })
    await assert.rejects(pending, { message: signInMessage })
    assert.deepEqual(signedOut, [])
})

test('an answer that outlived its window is checked again instead of ending the account', async () => {
    const { clock, backend, signedOut, session } = createSession()
    await session.require()
    clock.jump(2 * hour - 1_000)
    backend.accept(clock.now() + hour)
    assert.equal(await session.require(), 'alice')
    assert.equal(backend.calls.length, 2)
    assert.equal(clock.pending(), 1)
    assert.deepEqual(signedOut, [])
})

function createVerifier({ respond, token = 'secret', readToken, now = () => 1_000 } = {}) {
    const requests = []
    const verify = createSessionVerifier({
        apiUrl: 'https://api.example/api/',
        readToken: readToken ?? (async () => token),
        fetch: async (url, init) => {
            requests.push({ url, init })
            return respond()
        },
        now,
    })
    return { verify, requests }
}

const answer = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const validBody = { user: { id: 'alice' }, session: { expiresAt: new Date(10_000_000).toISOString() } }

test('the verifier sends the stored token to the session endpoint and returns the account', async () => {
    const { verify, requests } = createVerifier({ respond: () => answer(validBody) })
    assert.deepEqual(await verify(), { id: 'alice', expiresAt: 10_000_000 })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.example/api/auth/get-session')
    assert.deepEqual(requests[0].init.headers, { Authorization: 'Bearer secret' })
    assert.equal(requests[0].init.credentials, 'omit')
    assert.equal(requests[0].init.redirect, 'error')
    assert.ok(requests[0].init.signal instanceof AbortSignal)
})

test('the verifier treats refusals of the session as final', async () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
        const { verify } = createVerifier({ respond: () => answer(null, status) })
        await assert.rejects(verify(), (error) => error.message === signInMessage && error.transient !== true, status)
    }
})

test('the verifier treats an unavailable server as transient', async () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504, 530]) {
        const { verify } = createVerifier({ respond: () => answer(null, status) })
        await assert.rejects(verify(), (error) => error.transient === true, status)
    }
})

test('the verifier treats network failures, timeouts and unreadable answers as transient', async () => {
    const failures = [
        () => Promise.reject(new TypeError('fetch failed')),
        () => Promise.reject(new DOMException('The operation timed out', 'TimeoutError')),
        () => ({ ok: true, status: 200, json: async () => JSON.parse('<html>') }),
    ]
    for (const respond of failures) {
        const { verify } = createVerifier({ respond })
        await assert.rejects(verify(), (error) => error.transient === true)
    }
})

test('the verifier rejects answers that do not name a live session', async () => {
    const answers = [
        null,
        {},
        { user: { id: 'alice' } },
        { user: {}, session: validBody.session },
        { user: { id: 42 }, session: validBody.session },
        { user: { id: '' }, session: validBody.session },
        { user: { id: 'alice' }, session: { expiresAt: 'tomorrow' } },
        { user: { id: 'alice' }, session: { expiresAt: new Date(500).toISOString() } },
    ]
    for (const body of answers) {
        const { verify } = createVerifier({ respond: () => answer(body) })
        await assert.rejects(verify(), (error) => error.message === signInMessage && error.transient !== true)
    }
})

test('the verifier does not call the server without a readable token', async () => {
    const failure = Object.assign(new Error('no such file'), { code: 'ENOENT' })
    const { verify, requests } = createVerifier({
        respond: () => answer(validBody),
        readToken: async () => {
            throw failure
        },
    })
    await assert.rejects(verify(), (error) => error === failure && error.transient !== true)
    assert.equal(requests.length, 0)
})

test('only server errors, timeouts and rate limits count as transient statuses', () => {
    const transient = [408, 425, 429, 500, 599]
    const final = [200, 301, 400, 401, 403, 404, 410, 422, 499]
    for (const status of transient) assert.equal(isTransientStatus(status), true, String(status))
    for (const status of final) assert.equal(isTransientStatus(status), false, String(status))
})

test('the sign-out reports the account whose session ended and nothing when none was verified', async () => {
    const { clock, backend, endedAccounts, session } = createSession()
    await session.require()
    backend.refuse()
    await clock.advance(minute)
    assert.deepEqual(endedAccounts, ['alice'])
    const fresh = createSession()
    fresh.backend.refuse()
    await assert.rejects(fresh.session.require(), { message: signInMessage })
    assert.deepEqual(fresh.endedAccounts, [undefined])
})

test('the verified callback fires once per confirmation by the server and never during an outage', async () => {
    const verified = []
    const { clock, backend, session } = createSession({ onVerified: (account) => verified.push(account) })
    await Promise.all([session.require(), session.require(), session.require()])
    await session.require()
    assert.deepEqual(verified, ['alice'])
    backend.unreachable()
    await clock.advance(minute)
    assert.equal(session.status(), 'stale')
    await session.require()
    await clock.advance(30_000)
    assert.deepEqual(verified, ['alice'])
    backend.accept()
    await clock.advance(10_000)
    assert.deepEqual(verified, ['alice', 'alice'])
})

test('a failing verified callback surfaces its error without ending the session', async () => {
    const { signedOut, session } = createSession({
        onVerified: () => {
            throw new Error('callback failed')
        },
    })
    await assert.rejects(session.require(), { message: 'callback failed' })
    assert.equal(signedOut.length, 0)
    assert.equal(session.status(), 'verified')
})
