function createEmailSignIn({ apiUrl, origin, request = fetch }) {
    let challenge
    let signInAttempt = 0

    async function post(path, body, headers = {}) {
        const response = await request(`${apiUrl}/${path}`, {
            method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
            credentials: 'omit',
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
        })
        const data = await response.json().catch(() => null)
        if (!response.ok) throw new Error(typeof data?.message === 'string' ? data.message : 'Could not sign in.')
        return { response, data }
    }

    function setChallenge(response) {
        const setCookies =
            typeof response.headers.getSetCookie === 'function'
                ? response.headers.getSetCookie()
                : (response.headers.get('set-cookie') || '').split(/,(?=\s*[^;,=\s]+=)/)
        // Use the API's cookie namespace, which can differ from the installed app's data directory.
        const cookies = setCookies
            .map((value) => value.trim().split(';', 1)[0])
            .filter((value) => /^[\w.-]+\.two_factor=[^;\s]+$/.test(value))
        if (cookies.length !== 1) throw new Error('Could not start email verification.')
        challenge = { cookie: cookies[0], expires: Date.now() + 600_000 }
        return { ok: true }
    }

    return async function emailSignIn(action, input = {}) {
        if (action === 'oauth') {
            const { flow, state, verifier } = input
            if (
                typeof flow !== 'string' ||
                !/^[a-f0-9]{64}$/.test(flow) ||
                typeof state !== 'string' ||
                !/^[A-Za-z0-9_-]{43}$/.test(state) ||
                typeof verifier !== 'string' ||
                !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)
            )
                throw new Error('Invalid desktop sign-in request.')
            const attempt = ++signInAttempt
            const { response, data } = await post('native-auth/oauth/poll', { flow, state, verifier })
            const status = data?.status
            if (!['pending', 'ready', 'cancelled', 'failed'].includes(status))
                throw new Error('Invalid desktop sign-in response.')
            if (attempt !== signInAttempt) throw new Error('A new sign-in has started.')
            if (status === 'ready') setChallenge(response)
            return { ok: true, status }
        }
        if (action === 'start') {
            const { email, password, captcha } = input
            if (
                typeof email !== 'string' ||
                email.length > 254 ||
                !email.includes('@') ||
                typeof password !== 'string' ||
                !password ||
                password.length > 1024 ||
                (captcha !== undefined && (typeof captcha !== 'string' || captcha.length > 2048))
            )
                throw new Error('Invalid email sign-in request.')
            const attempt = ++signInAttempt
            challenge = undefined
            const { response, data } = await post(
                'auth/sign-in/email',
                { email, password },
                captcha ? { 'x-captcha-response': captcha } : {},
            )
            if (attempt !== signInAttempt) throw new Error('A new sign-in has started.')
            if (data?.twoFactorRedirect !== true) throw new Error('Could not start email verification.')
            return setChallenge(response)
        }
        if (!challenge || Date.now() >= challenge.expires) throw new Error('Sign-in expired. Start sign-in again.')
        const currentChallenge = challenge
        const attempt = signInAttempt
        const headers = { Cookie: currentChallenge.cookie }
        if (action === 'send') {
            await post('auth/two-factor/send-otp', {}, headers)
            return { ok: true }
        }
        if (action !== 'verify' || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code))
            throw new Error('Enter the six-digit verification code.')
        const { response } = await post('auth/two-factor/verify-otp', { code: input.code }, headers)
        if (attempt !== signInAttempt || challenge !== currentChallenge) throw new Error('A new sign-in has started.')
        challenge = undefined
        const token = response.headers.get('set-auth-token')
        if (!token || !token.includes('.')) throw new Error('Could not establish the desktop session.')
        return { ok: true, token }
    }
}

module.exports = { createEmailSignIn }
