'use client'

import Link from 'next/link'
import { isDesktop, isNative } from '@/lib/native/platform'
import { openAccount, prepareNativePasswordReset } from '@/lib/native/auth'
import { usePublicConfig } from '@/lib/public-config'
import type { SubmitEvent } from 'react'
import { useState } from 'react'
import { LuExternalLink, LuLoaderCircle as LoaderCircleIcon } from 'react-icons/lu'

import { Button } from '@/components/ui/button'
import Turnstile, { turnstileSiteKey } from '@/components/Turnstile'
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { requestPasswordReset } from '@/lib/api/auth'
import { apiErrorMessage } from '@/lib/api/errors'

const browserOnly = isNative && !isDesktop

export default function ForgotPasswordForm() {
    const publicConfig = usePublicConfig()
    const siteKey = turnstileSiteKey(publicConfig)
    const [email, setEmail] = useState('')
    const [message, setMessage] = useState<string | null>(null)
    const [sent, setSent] = useState(false)
    const [pending, setPending] = useState(false)
    const [captchaResponse, setCaptchaResponse] = useState<string | null>(null)
    const [captchaResetSignal, setCaptchaResetSignal] = useState(0)

    const handleSubmit = async (event: SubmitEvent) => {
        event.preventDefault()

        const normalizedEmail = email.trim().toLowerCase()

        setMessage(null)
        setSent(false)

        if (!publicConfig) {
            setMessage('Sign-in settings are loading or unavailable. Please try again.')
            return
        }
        if (publicConfig.captcha?.enabled && !siteKey) {
            setMessage('The security check is unavailable. Please try again later.')
            return
        }
        if (siteKey && !captchaResponse) {
            setMessage('Please complete the security check.')
            return
        }

        setPending(true)

        try {
            if (!publicConfig.features.passwordReset) {
                throw new Error('Password reset is unavailable. Contact support.')
            }
            const flow = new URLSearchParams(window.location.search).get('flow')
            await requestPasswordReset(
                {
                    email: normalizedEmail,
                    redirectTo:
                        flow && /^[a-f0-9]{64}$/.test(flow)
                            ? `${process.env.NEXT_PUBLIC_APP_URL}/native/reset?${new URLSearchParams({ flow })}`
                            : '/reset-password',
                },
                captchaResponse,
            )

            setSent(true)
            setMessage('If an account exists, a password reset link is on its way.')
        } catch (error) {
            setMessage(apiErrorMessage(error, 'Could not send reset instructions. Please try again.'))
        } finally {
            setPending(false)
            if (siteKey) {
                setCaptchaResponse(null)
                setCaptchaResetSignal((value) => value + 1)
            }
        }
    }

    if (browserOnly)
        return (
            <Card>
                <CardHeader>
                    <h1 data-slot='card-title'>Reset your password</h1>
                    <CardDescription>Request a reset link by email.</CardDescription>
                </CardHeader>
                <CardContent className='flex flex-col gap-4'>
                    <Button
                        className='account-action account-browser-action'
                        disabled={pending}
                        onClick={async () => {
                            setPending(true)
                            setMessage(null)
                            try {
                                const { browserUrl } = await prepareNativePasswordReset()
                                await openAccount(browserUrl)
                            } catch (error) {
                                setMessage(
                                    apiErrorMessage(error, 'Could not open password recovery. Please try again.'),
                                )
                            } finally {
                                setPending(false)
                            }
                        }}
                    >
                        {pending ? 'Opening…' : 'Request reset link'}
                        {pending ? (
                            <LoaderCircleIcon aria-hidden className='animate-spin' />
                        ) : (
                            <LuExternalLink aria-hidden />
                        )}
                    </Button>
                    {message && (
                        <p className='account-message' role='alert'>
                            {message}
                        </p>
                    )}
                    <Button variant='outline' className='account-secondary self-start' asChild>
                        <Link href='/login'>Back to log in</Link>
                    </Button>
                </CardContent>
            </Card>
        )

    return (
        <Card className='w-sm border-foreground/15 bg-background'>
            <CardHeader>
                <h1 data-slot='card-title'>Reset your password</h1>
                <CardDescription>Enter your email and we will send you a reset link.</CardDescription>
            </CardHeader>
            <CardContent className='flex flex-col gap-5'>
                <form onSubmit={handleSubmit} className='flex flex-col gap-3'>
                    <label className='flex flex-col gap-1.5 text-sm font-medium'>
                        Email
                        <Input
                            autoComplete='email'
                            disabled={pending}
                            onChange={(event) => setEmail(event.target.value)}
                            required
                            type='email'
                            value={email}
                        />
                    </label>

                    {message && (
                        <p className='account-message' role={sent ? 'status' : 'alert'}>
                            {message}
                        </p>
                    )}

                    {publicConfig && !publicConfig.features.passwordReset && (
                        <p>Password reset is unavailable. Contact support.</p>
                    )}
                    <Turnstile siteKey={siteKey} onTokenChange={setCaptchaResponse} resetSignal={captchaResetSignal} />

                    <Button
                        className='account-action'
                        type='submit'
                        disabled={pending || publicConfig?.features.passwordReset === false}
                    >
                        {pending && <LoaderCircleIcon data-icon='inline-start' className='animate-spin' />}
                        Send reset link
                    </Button>
                </form>

                <Button variant='outline' className='account-secondary self-start' asChild>
                    <Link href='/login'>Back to log in</Link>
                </Button>
            </CardContent>
        </Card>
    )
}
