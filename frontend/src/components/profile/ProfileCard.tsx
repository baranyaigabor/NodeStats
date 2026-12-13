'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState, type SubmitEvent } from 'react'
import { LuArrowLeft, LuCheck, LuLogOut, LuMail } from 'react-icons/lu'
import { toast } from 'sonner'

import Turnstile, { turnstileSiteKey } from '@/components/Turnstile'
import { WebAppSection } from '@/components/desktop/ExternalLinks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { requestPasswordReset } from '@/lib/api/auth'
import { apiErrorMessage } from '@/lib/api/errors'
import { updateCurrentUserProfile } from '@/lib/api/user'
import { authClient } from '@/lib/auth-client'
import { workspaceHref } from '@/lib/auth-redirect'
import { isDesktop, isNative } from '@/lib/native/platform'
import { usePublicConfig } from '@/lib/public-config'
import { useSession } from '@/lib/use-session'

export default function ProfileCard() {
    const { data, refetch } = useSession()
    const router = useRouter()
    const publicConfig = usePublicConfig()
    const siteKey = turnstileSiteKey(publicConfig)
    const [busy, setBusy] = useState<'name' | 'reset' | 'logout' | null>(null)
    const [resetState, setResetState] = useState<{ sent: boolean; message: string } | null>(null)
    const [captchaResponse, setCaptchaResponse] = useState<string | null>(null)
    const [captchaResetSignal, setCaptchaResetSignal] = useState(0)
    const user = data?.user
    const resetAvailable = publicConfig?.features.passwordReset

    async function saveName(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        const name = String(new FormData(event.currentTarget).get('name')).trim()
        setBusy('name')
        try {
            if (name.length < 2) throw new Error('Enter at least two characters.')
            await updateCurrentUserProfile({ name })
            await refetch()
            toast.success('Name updated.')
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not save changes.')
        } finally {
            setBusy(null)
        }
    }

    async function sendResetLink(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (!user || !resetAvailable || busy || resetState?.sent) return
        if (siteKey && !captchaResponse) {
            setResetState({ sent: false, message: 'Complete the security check before sending a reset link.' })
            return
        }

        setResetState(null)
        setBusy('reset')
        try {
            await requestPasswordReset({ email: user.email, redirectTo: '/reset-password' }, captchaResponse)
            setResetState({ sent: true, message: 'Check your inbox for a link to choose a new password.' })
        } catch (error) {
            setResetState({
                sent: false,
                message: apiErrorMessage(error, 'Could not send a reset link. Please try again.'),
            })
            if (siteKey) {
                setCaptchaResponse(null)
                setCaptchaResetSignal((value) => value + 1)
            }
        } finally {
            setBusy(null)
        }
    }

    async function logout() {
        setBusy('logout')
        try {
            const result = await authClient.signOut()
            if (result.error) throw new Error()
            router.replace(isDesktop ? '/' : '/login')
        } catch {
            toast.error('Could not log out.')
            setBusy(null)
        }
    }

    if (!user)
        return (
            <div className='loading-pane' role='status'>
                Loading profile…
            </div>
        )

    return (
        <article className='mx-auto grid max-w-2xl gap-7 px-5 py-8'>
            <header className='flex items-center justify-between gap-3'>
                <div className='flex items-center gap-3'>
                    <Button asChild size='icon' variant='outline'>
                        <Link
                            href={workspaceHref(user.id)}
                            replace
                            aria-label='Back to Workspace'
                            title='Back to Workspace'
                        >
                            <LuArrowLeft aria-hidden='true' />
                        </Link>
                    </Button>
                    <h1 className='text-2xl font-semibold'>Profile</h1>
                </div>
                <Button type='button' variant='outline' disabled={!!busy} onClick={logout}>
                    <LuLogOut aria-hidden='true' />
                    {busy === 'logout' ? 'Logging out…' : 'Log out'}
                </Button>
            </header>

            <fieldset className='grid gap-4 rounded-xl border border-border p-5'>
                <legend className='px-2 font-semibold'>Account</legend>
                <form onSubmit={saveName} className='grid gap-3'>
                    <label htmlFor='profile-name' className='text-sm font-medium'>
                        Name
                    </label>
                    <div className='flex flex-col gap-2 sm:flex-row sm:items-center'>
                        <Input
                            id='profile-name'
                            name='name'
                            autoComplete='name'
                            defaultValue={user.name}
                            minLength={2}
                            maxLength={100}
                            readOnly={busy === 'name'}
                            required
                            className='h-10 max-w-sm rounded-[7px] border-border bg-background px-3 text-sm hover:border-input hover:bg-card'
                        />
                        <Button type='submit' variant='outline' className='h-10 w-fit px-4' disabled={!!busy}>
                            {busy === 'name' ? 'Saving…' : 'Save name'}
                        </Button>
                    </div>
                </form>
                <dl className='grid gap-1 border-t border-border pt-4'>
                    <dt className='text-sm font-medium'>Email address</dt>
                    <dd className='font-mono text-xs break-all text-muted-foreground'>{user.email}</dd>
                </dl>
            </fieldset>

            <fieldset className='grid gap-3 rounded-xl border border-border p-5'>
                <legend className='px-2 font-semibold'>Security</legend>
                <form onSubmit={sendResetLink} className='grid gap-3'>
                    <div className='grid gap-1'>
                        <h2 className='text-sm font-medium'>Password</h2>
                        <p className='text-sm text-muted-foreground'>
                            {resetAvailable === false
                                ? 'Password reset emails are currently unavailable.'
                                : 'We’ll send a reset link to your account email.'}
                        </p>
                    </div>
                    {!(isNative && !isDesktop) && siteKey && resetAvailable && !resetState?.sent && (
                        <div>
                            <Turnstile
                                siteKey={siteKey}
                                onTokenChange={setCaptchaResponse}
                                resetSignal={captchaResetSignal}
                            />
                        </div>
                    )}
                    {isNative && !isDesktop && resetAvailable ? (
                        <Button asChild className='h-10 w-fit px-4'>
                            <Link href='/forgot-password'>
                                <LuMail aria-hidden='true' /> Reset password
                            </Link>
                        </Button>
                    ) : (
                        <Button
                            type='submit'
                            className='h-10 w-fit px-4'
                            disabled={!!busy || !resetAvailable || resetState?.sent}
                        >
                            {resetState?.sent ? <LuCheck aria-hidden='true' /> : <LuMail aria-hidden='true' />}
                            {busy === 'reset' ? 'Sending…' : resetState?.sent ? 'Link requested' : 'Email reset link'}
                        </Button>
                    )}
                    {resetState && (
                        <p
                            className={resetState.sent ? 'text-sm text-foreground' : 'text-sm text-destructive'}
                            role={resetState.sent ? 'status' : 'alert'}
                        >
                            {resetState.message}
                        </p>
                    )}
                </form>
            </fieldset>

            <WebAppSection signedIn={true} />
        </article>
    )
}
