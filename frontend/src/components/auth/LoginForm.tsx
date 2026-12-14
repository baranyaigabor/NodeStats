'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react'
import { LuArrowLeft, LuArrowRight, LuLoaderCircle, LuLockKeyhole, LuRefreshCw } from 'react-icons/lu'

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
const codeLength = 6
const emptyCode = Array<string>(codeLength).fill('')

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
    const [codeDigits, setCodeDigits] = useState(emptyCode)
    const codeInputs = useRef<Array<HTMLInputElement | null>>([])
    const code = codeDigits.join('')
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

    function focusCodeDigit(index: number) {
        const input = codeInputs.current[index]
        input?.focus()
        input?.select()
    }

    function enterCodeDigits(index: number, digits: string) {
        const start = digits.length === codeLength ? 0 : index
        setCodeDigits((previous) => previous.map((digit, position) => digits[position - start] ?? digit))
        focusCodeDigit(Math.min(start + digits.length, codeLength - 1))
    }

    function clearCodeDigit(index: number) {
        setCodeDigits((previous) => previous.map((digit, position) => (position === index ? '' : digit)))
    }

    async function verifyCode(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (pending || code.length !== codeLength) return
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
            setCodeDigits(emptyCode)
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
                        (oauthCode || !email.trim() ? (
                            'Enter the 6-digit sign-in code sent to your email.'
                        ) : (
                            <>
                                Enter the 6-digit sign-in code for{' '}
                                <strong className='break-all text-foreground'>{email.trim()}</strong>.
                            </>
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
                            <fieldset className='min-w-0' disabled={pending}>
                                <legend className='sr-only'>Verification code</legend>
                                <div className='grid grid-cols-6 gap-2'>
                                    {codeDigits.map((digit, index) => (
                                        <Input
                                            key={index}
                                            ref={(input) => {
                                                codeInputs.current[index] = input
                                            }}
                                            aria-label={`Digit ${index + 1} of ${codeLength}`}
                                            className='account-code'
                                            autoComplete={index === 0 ? 'one-time-code' : 'off'}
                                            inputMode='numeric'
                                            pattern='[0-9]'
                                            maxLength={index === 0 ? codeLength : 1}
                                            placeholder='0'
                                            onFocus={(event) => event.currentTarget.select()}
                                            onClick={(event) => event.currentTarget.select()}
                                            onChange={(event) => {
                                                const value = event.currentTarget.value
                                                if (!value) {
                                                    clearCodeDigit(index)
                                                } else if (/^(?:[0-9]|[0-9]{6})$/.test(value)) {
                                                    enterCodeDigits(index, value)
                                                } else {
                                                    const typedDigit = (event.nativeEvent as InputEvent).data
                                                    if (typedDigit && /^[0-9]$/.test(typedDigit)) {
                                                        enterCodeDigits(index, typedDigit)
                                                    }
                                                }
                                            }}
                                            onPaste={(event) => {
                                                event.preventDefault()
                                                const digits = event.clipboardData.getData('text').replace(/\D/g, '')
                                                if (digits.length > 0 && digits.length <= codeLength) {
                                                    enterCodeDigits(index, digits)
                                                }
                                            }}
                                            onKeyDown={(event) => {
                                                if (event.key === 'Backspace' && !digit && index > 0) {
                                                    event.preventDefault()
                                                    clearCodeDigit(index - 1)
                                                    focusCodeDigit(index - 1)
                                                } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                                                    const next = index + (event.key === 'ArrowLeft' ? -1 : 1)
                                                    if (next >= 0 && next < codeLength) {
                                                        event.preventDefault()
                                                        focusCodeDigit(next)
                                                    }
                                                }
                                            }}
                                            required
                                            value={digit}
                                        />
                                    ))}
                                </div>
                            </fieldset>
                            {error}
                            {notice && (
                                <p className='text-sm text-muted-foreground' role='status'>
                                    {notice}
                                </p>
                            )}
                            <Button
                                className='account-action'
                                type='submit'
                                disabled={pending || code.length !== codeLength}
                            >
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
                                    setCodeDigits(emptyCode)
                                    setMessage('')
                                    setNotice('')
                                    setResendLocked(false)
                                }}
                            >
                                <LuArrowLeft aria-hidden />
                                Back to log in
                            </Button>
                            <Button
                                variant='outline'
                                className='account-secondary'
                                disabled={pending || resendLocked}
                                onClick={resendCode}
                            >
                                <LuRefreshCw aria-hidden />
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
