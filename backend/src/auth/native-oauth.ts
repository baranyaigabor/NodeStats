import { applicationOrigin } from '@fullstack-starter/shared'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { CacheService } from '../cache/cache.service.js'

export const nativeOAuthInitiation = new AsyncLocalStorage<string>()

export function desktopOAuthOrigin() {
    const domain = process.env.CLOUDFLARE_NATIVE_API_DOMAIN?.trim()
    const url = process.env.NATIVE_API_URL?.trim() || (domain ? `https://${domain}` : applicationOrigin(process.env))
    return new URL(url).origin
}
export const nativeAuthKey = (flow: string) => `native-auth:${process.env.APP_ID}:${flow}`
export const hashNativeSecret = (value: string) => createHash('sha256').update(value).digest('base64url')

export type NativeFlow = {
    intent: 'sign-in' | 'password-reset'
    challenge: string
    state: string
    userId?: string
    codeHash?: string
    resetToken?: string
    provider?: string
    oauthStarted?: boolean
    otpChallenge?: string
    oauthFailure?: 'cancelled' | 'failed'
}

export async function completeDesktopOAuth(cache: CacheService, flow: string, provider: string, otpChallenge: string) {
    const key = nativeAuthKey(flow)
    const raw = await cache.get(key)
    if (!raw) return false
    const value = JSON.parse(raw) as NativeFlow
    if (value.provider !== provider || !value.oauthStarted || value.otpChallenge || value.oauthFailure) return false
    const updated = JSON.stringify({ ...value, otpChallenge })
    const accepted = await cache.client.eval(
        "if redis.call('GET',KEYS[1]) == ARGV[1] then redis.call('SET',KEYS[1],ARGV[2],'EX',60); return 1 else return 0 end",
        1,
        key,
        raw,
        updated,
    )
    return accepted === 1
}
