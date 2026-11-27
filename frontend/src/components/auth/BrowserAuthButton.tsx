'use client'

import type { SocialProvider } from '@fullstack-starter/shared'
import { useState } from 'react'
import { LuArrowRight, LuLoaderCircle } from 'react-icons/lu'
import { SocialProviderButtons } from '@/components/auth/SocialAuthButtons'
import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api/errors'
import { beginNativeSignIn } from '@/lib/native/auth'
import { isDesktop } from '@/lib/native/platform'
import { usePublicConfig } from '@/lib/public-config'

export default function BrowserAuthButton({
    page,
    showEmail = true,
    disabled = false,
}: {
    page: 'login' | 'register'
    showEmail?: boolean
    disabled?: boolean
}) {
    const config = usePublicConfig()
    const [error, setError] = useState('')
    const [pending, setPending] = useState<SocialProvider | 'email' | 'browser' | null>(null)
    const [browserOpened, setBrowserOpened] = useState(false)

    async function openBrowser(provider?: SocialProvider | 'browser') {
        setPending(provider ?? 'email')
        setError('')
        setBrowserOpened(false)
        try {
            await beginNativeSignIn(page, provider)
            setBrowserOpened(Boolean(provider))
        } catch (error) {
            setError(apiErrorMessage(error, 'Could not open the account form. Please try again.'))
        } finally {
            setPending(null)
        }
    }

    return (
        <div className='flex flex-col gap-3'>
            {isDesktop && (
                <SocialProviderButtons
                    providers={config?.socialProviders ?? []}
                    disabled={disabled || pending !== null}
                    pendingProvider={pending === 'email' || pending === 'browser' ? null : pending}
                    onContinue={(provider) => void openBrowser(provider)}
                />
            )}
            {showEmail && (
                <Button
                    className='account-action account-browser-action'
                    disabled={disabled || pending !== null}
                    onClick={() => void openBrowser()}
                >
                    {pending === 'email' ? 'Opening…' : page === 'login' ? 'Log in with email' : 'Create account'}
                    {pending === 'email' ? (
                        <LuLoaderCircle aria-hidden className='animate-spin' />
                    ) : (
                        <LuArrowRight aria-hidden />
                    )}
                </Button>
            )}
            {isDesktop && page === 'login' && (
                <Button
                    type='button'
                    variant='outline'
                    className='account-secondary'
                    disabled={disabled || pending !== null}
                    onClick={() => void openBrowser('browser')}
                >
                    {pending === 'browser' ? 'Opening…' : 'Use browser session'}
                    {pending === 'browser' ? (
                        <LuLoaderCircle aria-hidden className='animate-spin' />
                    ) : (
                        <LuArrowRight aria-hidden />
                    )}
                </Button>
            )}
            {browserOpened && (
                <p className='text-sm text-muted-foreground' role='status'>
                    Finish signing in using your browser, then choose Open app.
                </p>
            )}
            {error && (
                <p className='account-message' role='alert'>
                    {error}
                </p>
            )}
        </div>
    )
}
