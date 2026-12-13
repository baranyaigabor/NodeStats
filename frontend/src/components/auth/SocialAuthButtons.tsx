'use client'

import { SocialProviderSchema, type SocialProvider } from '@fullstack-starter/shared'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { FaApple, FaFacebook, FaGithub, FaGoogle, FaMicrosoft } from 'react-icons/fa'
import { LuLoaderCircle } from 'react-icons/lu'

import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api/errors'
import { authClient } from '@/lib/auth-client'
import { authPagePath, nativeAuthReturnPath, postAuthPath } from '@/lib/auth-redirect'
import { beginDesktopOAuth } from '@/lib/native/auth'
import { isDesktop } from '@/lib/native/platform'
import { usePublicConfigStatus } from '@/lib/public-config'

const providerDetails = {
    apple: { icon: FaApple, label: 'Apple' },
    facebook: { icon: FaFacebook, label: 'Facebook' },
    github: { icon: FaGithub, label: 'GitHub' },
    google: { icon: FaGoogle, label: 'Google' },
    microsoft: { icon: FaMicrosoft, label: 'Microsoft' },
} satisfies Record<SocialProvider, { icon: typeof FaApple; label: string }>

const signInError = 'Could not continue with this sign-in provider. Please try again.'

export function SocialProviderButtons({
    providers,
    pendingProvider,
    message = '',
    notice = '',
    disabled,
    onContinue,
    onCancel,
}: {
    providers: SocialProvider[]
    pendingProvider: SocialProvider | null
    message?: string
    notice?: string
    disabled: boolean
    onContinue: (provider: SocialProvider) => void
    onCancel?: () => void
}) {
    if (providers.length === 0 && !message && !notice) return null

    return (
        <div className='flex flex-col gap-3'>
            {providers.map((provider) => {
                const { icon: Icon, label } = providerDetails[provider]
                return (
                    <Button
                        className='account-secondary'
                        disabled={disabled || pendingProvider !== null}
                        key={provider}
                        onClick={() => onContinue(provider)}
                        type='button'
                        variant='outline'
                    >
                        {pendingProvider === provider ? (
                            <LuLoaderCircle aria-hidden className='animate-spin' />
                        ) : (
                            <Icon aria-hidden />
                        )}
                        Continue with {label}
                    </Button>
                )
            })}
            {notice && (
                <div className='flex flex-wrap items-center gap-2'>
                    <p className='text-sm text-muted-foreground' role='status'>
                        {notice}
                    </p>
                    {onCancel && (
                        <Button variant='ghost' type='button' onClick={onCancel}>
                            Cancel
                        </Button>
                    )}
                </div>
            )}
            {message && (
                <p className='account-message' role='alert'>
                    {message}
                </p>
            )}
            {providers.length > 0 && (
                <div className='flex items-center gap-3 text-xs text-muted-foreground' aria-hidden='true'>
                    <span className='h-px flex-1 bg-border' />
                    or
                    <span className='h-px flex-1 bg-border' />
                </div>
            )}
        </div>
    )
}

export default function SocialAuthButtons({ page, disabled }: { page: 'login' | 'register'; disabled: boolean }) {
    const { config, failed, retry } = usePublicConfigStatus()
    const router = useRouter()
    const desktopSignIn = useRef<AbortController | null>(null)
    const [pendingProvider, setPendingProvider] = useState<SocialProvider | null>(null)
    const [message, setMessage] = useState('')
    const [browserOpened, setBrowserOpened] = useState(false)
    const [emailOnly, setEmailOnly] = useState(false)

    useEffect(() => {
        const search = new URLSearchParams(window.location.search)
        setEmailOnly(Boolean(nativeAuthReturnPath(search) && search.get('method') === 'email'))
        const error = search.get('error')
        if (error === 'account_not_linked') {
            setMessage('An account with this email already exists. Use your original sign-in method.')
        } else if (error === 'access_denied') {
            setMessage('Sign-in was cancelled or denied. You can try again or choose another provider.')
        } else if (error) {
            setMessage(signInError)
        }
    }, [])

    useEffect(() => () => desktopSignIn.current?.abort(), [])

    const cancelDesktopSignIn = useCallback(() => {
        desktopSignIn.current?.abort()
        setPendingProvider(null)
        setBrowserOpened(false)
    }, [])

    useEffect(() => {
        if (disabled && desktopSignIn.current) cancelDesktopSignIn()
    }, [cancelDesktopSignIn, disabled])

    const continueWith = useCallback(
        async (provider: SocialProvider) => {
            setPendingProvider(provider)
            setMessage('')
            setBrowserOpened(false)
            const controller = new AbortController()
            if (isDesktop) desktopSignIn.current = controller
            try {
                if (isDesktop) {
                    const path = await beginDesktopOAuth(provider, controller.signal, () => setBrowserOpened(true))
                    router.replace(path)
                } else {
                    const { data, error } = await authClient.signIn.social({
                        provider,
                        callbackURL: postAuthPath(),
                        errorCallbackURL: authPagePath(page),
                    })
                    if (error || !data?.url) throw new Error(signInError)
                }
            } catch (error) {
                if (!controller.signal.aborted) setMessage(apiErrorMessage(error, signInError))
            } finally {
                if (desktopSignIn.current === controller) desktopSignIn.current = null
                if (!controller.signal.aborted) {
                    setPendingProvider(null)
                    setBrowserOpened(false)
                }
            }
        },
        [page, router],
    )

    useEffect(() => {
        if (isDesktop || !config) return
        const url = new URL(window.location.href)
        const search = url.searchParams
        if (!nativeAuthReturnPath(search) || search.get('method') === 'email' || !search.has('provider')) return
        const provider = SocialProviderSchema.safeParse(search.get('provider'))
        search.delete('provider')
        // Keep Back and OAuth error redirects on the form so the provider opens only once.
        window.history.replaceState(window.history.state, '', url)
        if (search.has('error')) return
        if (!config.native?.enabled || !provider.success || !config.socialProviders.includes(provider.data)) {
            setMessage('This sign-in provider is unavailable. Choose another way to continue.')
            return
        }
        void continueWith(provider.data)
    }, [config, continueWith])

    return (
        <>
            {!config &&
                !emailOnly &&
                (failed ? (
                    <p className='account-message' role='alert'>
                        Could not load sign-in options.{' '}
                        <button className='underline' type='button' onClick={retry}>
                            Try again
                        </button>
                    </p>
                ) : (
                    <p role='status'>Loading sign-in options…</p>
                ))}
            <SocialProviderButtons
                providers={emailOnly ? [] : (config?.socialProviders ?? [])}
                pendingProvider={pendingProvider}
                message={message}
                notice={
                    browserOpened
                        ? 'Finish signing in with your provider. NodeStats will reopen for your email code.'
                        : ''
                }
                disabled={disabled}
                onCancel={isDesktop ? cancelDesktopSignIn : undefined}
                onContinue={(provider) => void continueWith(provider)}
            />
        </>
    )
}
