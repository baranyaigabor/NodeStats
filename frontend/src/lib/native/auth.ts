import { connectNodePath, postAuthPath } from '../auth-redirect'
import { apiRequest, parseApiResponse } from '../api/api-helper'
import { apiUrl } from '../api/url'
import { startNativeAuth, exchangeNativeAuth } from '../api/generated/client'
import { siteUrl } from '../constants'
import {
    NativeStartResponseSchema,
    NativeExchangeResponseSchema,
    NativeWebHandoffResponseSchema,
    type SocialProvider,
} from '@fullstack-starter/shared'
import { isDesktop, nativeStorageKey, requireNativePlatform, setSessionToken } from './platform'

const random = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    return btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '')
}
const base64url = (buffer: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(buffer)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '')
async function beginNativeFlow(intent: 'sign-in' | 'password-reset', provider?: SocialProvider) {
    const platform = requireNativePlatform()
    const verifier = random()
    const state = random()
    const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
    const { flow, browserUrl, expiresIn } = parseApiResponse(
        await startNativeAuth({ challenge, state, intent, ...(provider ? { provider } : {}) }),
        NativeStartResponseSchema,
    )
    const expectedOrigin = new URL(provider ? apiUrl('/') : process.env.NEXT_PUBLIC_APP_URL!).origin
    const browser = new URL(browserUrl)
    if (browser.origin !== expectedOrigin || (provider && browser.pathname !== `/api/native-auth/oauth/${flow}`))
        throw new Error('Invalid browser sign-in address')
    if (!provider)
        await platform.secureStorage.set(
            nativeStorageKey('pending'),
            JSON.stringify({
                flow,
                state,
                verifier,
                intent,
                returnTo:
                    isDesktop && intent === 'sign-in' && postAuthPath() === connectNodePath
                        ? connectNodePath
                        : undefined,
                expires: Date.now() + 300000,
            }),
        )
    return {
        browserUrl,
        flow,
        state,
        verifier,
        expiresAt: Date.now() + expiresIn * 1000,
        redirectTo: `${process.env.NEXT_PUBLIC_APP_URL}/native/reset?${new URLSearchParams({ flow })}`,
    }
}
export async function openAccount(url: string) {
    const platform = requireNativePlatform()
    if (platform.openAccount) return platform.openAccount(url)
    return platform.openExternal(url)
}

export async function beginNativeSignIn(page: 'login' | 'register') {
    const { browserUrl } = await beginNativeFlow('sign-in')
    const connect = new URL(browserUrl)
    const account = new URL(`/${page}`, connect.origin)
    account.searchParams.set('redirectTo', connect.pathname + connect.search)
    await openAccount(account.href)
}
export async function beginDesktopOAuth(provider: SocialProvider, signal: AbortSignal, onOpened: () => void) {
    const platform = requireNativePlatform()
    if (!platform.emailSignIn) throw new Error('Desktop sign-in is unavailable. Update NodeStats.')
    const { browserUrl, flow, state, verifier, expiresAt } = await beginNativeFlow('sign-in', provider)
    signal.throwIfAborted()
    const returnTo = postAuthPath()
    await platform.openExternal(browserUrl)
    if (!signal.aborted) onOpened()
    while (!signal.aborted && Date.now() < expiresAt) {
        const { status } = await platform.emailSignIn('oauth', { flow, state, verifier })
        signal.throwIfAborted()
        if (status === 'ready') {
            const query = new URLSearchParams({ oauthCode: '1' })
            if (returnTo === connectNodePath) query.set('redirectTo', connectNodePath)
            return `/login?${query}`
        }
        if (status === 'cancelled') throw new Error('Sign-in was cancelled or denied.')
        if (status !== 'pending') throw new Error('Could not sign in with this provider. Please try again.')
        await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    signal.throwIfAborted()
    throw new Error('Desktop sign-in expired. Start again in the app.')
}

export async function openWebDashboard(signedIn: boolean) {
    const platform = requireNativePlatform()
    const webUrl = new URL(process.env.NEXT_PUBLIC_APP_URL || siteUrl)
    if (!signedIn) {
        await platform.openExternal(webUrl.origin)
        return
    }
    const { browserUrl } = await apiRequest(apiUrl('/native-auth/web-handoff'), NativeWebHandoffResponseSchema, {
        method: 'POST',
        body: '{}',
    })
    const target = new URL(browserUrl)
    const isLocalHttp = target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
    if (target.origin !== webUrl.origin || (target.protocol !== 'https:' && !isLocalHttp))
        throw new Error('Invalid web application address')
    await platform.openExternal(target.toString())
}

export async function prepareNativePasswordReset() {
    return beginNativeFlow('password-reset')
}

export async function handleNativeDeepLink(value: string): Promise<string> {
    const platform = requireNativePlatform()
    const url = new URL(value)
    if (
        url.protocol !== `${process.env.NEXT_PUBLIC_NATIVE_SCHEME}:` ||
        url.host !== 'auth' ||
        url.username ||
        url.password ||
        url.hash
    )
        throw new Error('Invalid application link')
    if (!['/callback', '/reset'].includes(url.pathname)) throw new Error('Unsupported application link')
    const raw = await platform.secureStorage.get(nativeStorageKey('pending'))
    if (!raw) throw new Error('No browser sign-in is pending')
    const pending = JSON.parse(raw)
    if (
        Date.now() > pending.expires ||
        pending.intent !== (url.pathname === '/reset' ? 'password-reset' : 'sign-in') ||
        pending.state !== url.searchParams.get('state') ||
        pending.flow !== url.searchParams.get('flow')
    )
        throw new Error('Invalid or expired browser sign-in')
    const code = url.searchParams.get('code')
    if (!code) throw new Error('Missing native authorization code')
    const data = parseApiResponse(
        await exchangeNativeAuth({
            flow: pending.flow,
            verifier: pending.verifier,
            state: pending.state,
            code,
        }),
        NativeExchangeResponseSchema,
    )
    if (url.pathname === '/reset') {
        if (typeof data.resetToken !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(data.resetToken))
            throw new Error('Invalid reset response')
        await platform.secureStorage.remove(nativeStorageKey('pending'))
        return `/reset-password?${new URLSearchParams({ token: data.resetToken })}`
    }
    const { token } = data
    if (typeof token !== 'string' || !token.includes('.')) throw new Error('Invalid session response')
    await setSessionToken(token)
    await platform.secureStorage.remove(nativeStorageKey('pending'))
    return isDesktop && pending.returnTo === connectNodePath ? connectNodePath : '/profile'
}
