'use client'

import { SocialProviderSchema, type SocialProvider } from '@fullstack-starter/shared'
import { useCallback, useEffect, useState } from 'react'
import { FaApple, FaFacebook, FaGithub, FaGoogle, FaMicrosoft } from 'react-icons/fa'
import { LuLoaderCircle } from 'react-icons/lu'

import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api/errors'
import { authClient } from '@/lib/auth-client'
import { authPagePath, nativeAuthReturnPath, postAuthPath } from '@/lib/auth-redirect'
import { beginNativeSignIn } from '@/lib/native/auth'
import { isDesktop } from '@/lib/native/platform'
import { usePublicConfig } from '@/lib/public-config'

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
}: {
    providers: SocialProvider[]
    pendingProvider: SocialProvider | null
    message?: string
    notice?: string
    disabled: boolean
    onContinue: (provider: SocialProvider) => void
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
                <p className='text-sm text-muted-foreground' role='status'>
                    {notice}
                </p>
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
    const config = usePublicConfig()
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

    const continueWith = useCallback(
        async (provider: SocialProvider) => {
            setPendingProvider(provider)
            setMessage('')
            setBrowserOpened(false)
            try {
                if (isDesktop) {
                    await beginNativeSignIn(page, provider)
                    setBrowserOpened(true)
                } else {
                    const { data, error } = await authClient.signIn.social({
                        provider,
                        callbackURL: postAuthPath(),
                        errorCallbackURL: authPagePath(page),
                    })
                    if (error || !data?.url) throw new Error(signInError)
                }
            } catch (error) {
                setMessage(apiErrorMessage(error, signInError))
            } finally {
                setPendingProvider(null)
            }
        },
        [page],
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
        <SocialProviderButtons
            providers={emailOnly ? [] : (config?.socialProviders ?? [])}
            pendingProvider={pendingProvider}
            message={message}
            notice={browserOpened ? 'Finish signing in using your browser, then choose Open app.' : ''}
            disabled={disabled}
            onContinue={(provider) => void continueWith(provider)}
        />
    )
}
