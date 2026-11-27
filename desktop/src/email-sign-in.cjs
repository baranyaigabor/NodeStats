function createEmailSignIn({ apiUrl, appId, origin, request = fetch }) {
    let challenge
    const cookieName = `${appId}.two_factor`

    async function post(path, body, headers = {}) {
        const response = await request(`${apiUrl}/auth/${path}`, {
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

    return async function emailSignIn(action, input = {}) {
        if (action === 'start') {
            challenge = undefined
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
            const { response, data } = await post(
                'sign-in/email',
                { email, password },
                captcha ? { 'x-captcha-response': captcha } : {},
            )
            const setCookies =
                typeof response.headers.getSetCookie === 'function'
                    ? response.headers.getSetCookie()
                    : (response.headers.get('set-cookie') || '').split(/,(?=\s*[^;,=\s]+=)/)
            const cookie = setCookies
                .map((value) => value.trim().split(';', 1)[0])
                .find((value) => value.startsWith(`${cookieName}=`) || value.startsWith(`__Secure-${cookieName}=`))
            if (data?.twoFactorRedirect !== true || !cookie) throw new Error('Could not start email verification.')
            challenge = { cookie, expires: Date.now() + 600_000 }
            return { ok: true }
        }
        if (!challenge || Date.now() >= challenge.expires)
            throw new Error('Sign-in expired. Enter your password again.')
        const headers = { Cookie: challenge.cookie }
        if (action === 'send') {
            await post('two-factor/send-otp', {}, headers)
            return { ok: true }
        }
        if (action !== 'verify' || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code))
            throw new Error('Enter the six-digit verification code.')
        const { response } = await post('two-factor/verify-otp', { code: input.code }, headers)
        challenge = undefined
        const token = response.headers.get('set-auth-token')
        if (!token || !token.includes('.')) throw new Error('Could not establish the desktop session.')
        return { ok: true, token }
    }
}

module.exports = { createEmailSignIn }
