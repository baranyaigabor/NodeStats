'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react'
import { LuArrowRight, LuLoaderCircle, LuLockKeyhole } from 'react-icons/lu'

import BrowserAuthButton from '@/components/auth/BrowserAuthButton'
import SocialAuthButtons from '@/components/auth/SocialAuthButtons'
import Turnstile, { turnstileSiteKey } from '@/components/Turnstile'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { apiErrorMessage } from '@/lib/api/errors'
import { authClient } from '@/lib/auth-client'
import { authPagePath, postAuthPath } from '@/lib/auth-redirect'
import { isDesktop, isNative, requireNativePlatform, setSessionToken } from '@/lib/native/platform'
import { usePublicConfig } from '@/lib/public-config'
import { useSession } from '@/lib/use-session'

const browserOnly = isNative && !isDesktop

export default function LoginForm() {
    const router = useRouter()
    const oauthCode = useSearchParams().get('oauthCode') === '1'
    const publicConfig = usePublicConfig()
    const siteKey = turnstileSiteKey(publicConfig)
    const { refetch } = useSession()
    const title = useRef<HTMLHeadingElement>(null)
    const startedOAuthCode = useRef(false)
    const [email, setEmail] = useState('')
    const [password, setPassword] = useState('')
    const [code, setCode] = useState('')
    const [verifying, setVerifying] = useState(false)
    const [resendLocked, setResendLocked] = useState(false)
    const [message, setMessage] = useState('')
    const [notice, setNotice] = useState('')
    const [pending, setPending] = useState(false)
    const [captchaResponse, setCaptchaResponse] = useState<string | null>(null)
    const [captchaResetSignal, setCaptchaResetSignal] = useState(0)

    useEffect(() => {
        if (verifying) title.current?.focus()
    }, [verifying])

    useEffect(() => {
        if (!resendLocked) return
        const timer = window.setTimeout(() => setResendLocked(false), 30_000)
        return () => window.clearTimeout(timer)
    }, [resendLocked])

    const sendCode = useCallback(async () => {
        if (isDesktop) {
            const platform = requireNativePlatform()
            if (!platform.emailSignIn) throw new Error('Update NodeStats to sign in with email.')
            await platform.emailSignIn('send')
        } else {
            const { error } = await authClient.twoFactor.sendOtp()
            if (error) throw new Error(error.message || 'Could not request a code. Please try again.')
        }
        setResendLocked(true)
    }, [])

    useEffect(() => {
        if (browserOnly || !oauthCode || startedOAuthCode.current) return
        startedOAuthCode.current = true
        setVerifying(true)
        setPending(true)
        void sendCode()
            .catch((error) => setMessage(apiErrorMessage(error, 'Could not request a code. Please try again.')))
            .finally(() => setPending(false))
    }, [oauthCode, sendCode])

    async function submitPassword(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        setMessage('')
        if (!publicConfig) {
            setMessage('Sign-in settings are loading or unavailable. Please try again.')
            return
        }
        if (publicConfig.captcha?.enabled && !siteKey && !isDesktop) {
            setMessage('The security check is unavailable. Please try again later.')
            return
        }
        if (siteKey && !captchaResponse) {
            setMessage('Please complete the security check.')
            return
        }
        setPending(true)
        try {
            const address = email.trim().toLowerCase()
            if (isDesktop) {
                const platform = requireNativePlatform()
                if (!platform.emailSignIn) throw new Error('Update NodeStats to sign in with email.')
                let captcha = captchaResponse ?? undefined
                if (!siteKey) {
                    if (publicConfig.captcha?.enabled) {
                        if (!platform.verifySecurityCheck) throw new Error('Update NodeStats to sign in with email.')
                        captcha = await platform.verifySecurityCheck()
                    }
                }
                await platform.emailSignIn('start', { email: address, password, captcha })
            } else {
                const { data, error } = await authClient.signIn.email({
                    email: address,
                    password,
                    fetchOptions: captchaResponse ? { headers: { 'x-captcha-response': captchaResponse } } : undefined,
                })
                if (error) throw new Error(error.message || 'Could not log in.')
                if (!data || !('twoFactorRedirect' in data) || data.twoFactorRedirect !== true)
                    throw new Error('Could not start email verification. Please try again.')
            }
            setPassword('')
            setVerifying(true)
            await sendCode()
        } catch (error) {
            setMessage(apiErrorMessage(error, 'Could not log in. Please try again.'))
        } finally {
            setPending(false)
            setCaptchaResponse(null)
            if (siteKey) setCaptchaResetSignal((value) => value + 1)
        }
    }

    async function verifyCode(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        setPending(true)
        setMessage('')
        setNotice('')
        try {
            if (isDesktop) {
                const result = await requireNativePlatform().emailSignIn?.('verify', { code })
                if (!result?.token) throw new Error('Could not establish the desktop session.')
                await setSessionToken(result.token)
            } else {
                const { error } = await authClient.twoFactor.verifyOtp({ code })
                if (error) throw new Error(error.message || 'Could not verify the code.')
            }
            await refetch()
            router.replace(postAuthPath())
        } catch (error) {
            setMessage(apiErrorMessage(error, 'Could not verify the code. Please try again.'))
            setPending(false)
        }
    }

    async function resendCode() {
        setPending(true)
        setMessage('')
        setNotice('')
        try {
            await sendCode()
            setCode('')
            setNotice('Check your inbox for the latest code.')
        } catch (error) {
            setMessage(apiErrorMessage(error, 'Could not request a code. Please try again.'))
        } finally {
            setPending(false)
        }
    }

    const error = message && (
        <p className='account-message' role='alert'>
            {message}
        </p>
    )

    return (
        <Card>
            <CardHeader>
                <h1 data-slot='card-title' ref={title} tabIndex={-1} className='focus-visible:outline-none'>
                    {verifying ? 'Check your email' : 'Welcome back'}
                </h1>
                <CardDescription>
                    {verifying &&
                        (email.trim() ? (
                            <>
                                Enter the 6-digit sign-in code for{' '}
                                <strong className='break-all text-foreground'>{email.trim()}</strong>.
                            </>
                        ) : (
                            'Enter the 6-digit sign-in code sent to your email.'
                        ))}
                    {!verifying && 'Log in to your monitoring workspace.'}
                </CardDescription>
            </CardHeader>
            <CardContent className='flex flex-col gap-6'>
                {!browserOnly && !verifying && <SocialAuthButtons page='login' disabled={pending} />}
                {browserOnly ? (
                    <BrowserAuthButton page='login' />
                ) : verifying ? (
                    <>
                        <form onSubmit={verifyCode} className='flex flex-col'>
                            <label className='flex flex-col gap-1.5'>
                                Verification code
                                <Input
                                    className='account-code'
                                    autoComplete='one-time-code'
                                    inputMode='numeric'
                                    pattern='[0-9]{6}'
                                    maxLength={6}
                                    disabled={pending}
                                    placeholder='000000'
                                    onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
                                    required
                                    value={code}
                                />
                            </label>
                            {error}
                            {notice && (
                                <p className='text-sm text-muted-foreground' role='status'>
                                    {notice}
                                </p>
                            )}
                            <Button className='account-action' type='submit' disabled={pending || code.length !== 6}>
                                {pending ? (
                                    <LuLoaderCircle aria-hidden className='animate-spin' />
                                ) : (
                                    <LuLockKeyhole aria-hidden />
                                )}
                                Verify and log in
                            </Button>
                        </form>
                        <div className='account-alternatives'>
                            <Button
                                variant='outline'
                                className='account-secondary'
                                disabled={pending}
                                onClick={() => {
                                    if (oauthCode) {
                                        startedOAuthCode.current = false
                                        router.replace(authPagePath('login'))
                                    }
                                    setVerifying(false)
                                    setCode('')
                                    setMessage('')
                                    setNotice('')
                                    setResendLocked(false)
                                }}
                            >
                                Back to log in
                            </Button>
                            <Button
                                variant='outline'
                                className='account-secondary'
                                disabled={pending || resendLocked}
                                onClick={resendCode}
                            >
                                Resend code
                            </Button>
                        </div>
                    </>
                ) : (
                    <form onSubmit={submitPassword} className='flex flex-col'>
                        <label className='flex flex-col gap-1.5'>
                            Email
                            <Input
                                autoComplete='username'
                                disabled={pending}
                                onChange={(event) => setEmail(event.target.value)}
                                required
                                type='email'
                                value={email}
                            />
                        </label>
                        <label className='flex flex-col gap-1.5'>
                            Password
                            <Input
                                autoComplete='current-password'
                                disabled={pending}
                                onChange={(event) => setPassword(event.target.value)}
                                required
                                type='password'
                                value={password}
                            />
                        </label>
                        {error}
                        <Turnstile
                            siteKey={siteKey}
                            onTokenChange={setCaptchaResponse}
                            resetSignal={captchaResetSignal}
                        />
                        <Button className='account-action' type='submit' disabled={pending}>
                            Log in
                            {pending ? (
                                <LuLoaderCircle aria-hidden className='animate-spin' />
                            ) : (
                                <LuArrowRight aria-hidden />
                            )}
                        </Button>
                    </form>
                )}
                {!verifying && (
                    <div className='account-alternatives'>
                        <Button variant='outline' className='account-secondary' asChild>
                            <Link
                                href='/register'
                                prefetch={false}
                                onClick={(event) => {
                                    event.preventDefault()
                                    router.push(authPagePath('register'))
                                }}
                            >
                                Create an account
                            </Link>
                        </Button>
                        <Button variant='outline' className='account-secondary' asChild>
                            <Link href='/forgot-password' prefetch={false}>
                                Forgot password?
                            </Link>
                        </Button>
                    </div>
                )}
            </CardContent>
        </Card>
    )
}
