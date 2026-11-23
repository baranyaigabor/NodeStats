'use client'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState, type SubmitEvent } from 'react'
import { LuArrowLeft, LuLogOut } from 'react-icons/lu'
import { authClient } from '@/lib/auth-client'
import { updateCurrentUserProfile } from '@/lib/api/user'
import { useSession } from '@/lib/use-session'
import { toast } from 'sonner'

export default function ProfileCard() {
    const { data, isPending, refetch } = useSession()
    const router = useRouter()
    const [busy, setBusy] = useState('')
    const user = data?.user
    useEffect(() => {
        if (!isPending && !user) router.replace('/login')
    }, [isPending, user, router])
    async function submit(event: SubmitEvent<HTMLFormElement>, action: string) {
        event.preventDefault()
        const form = event.currentTarget
        const values = new FormData(form)
        setBusy(action)
        try {
            if (action === 'name') {
                const name = String(values.get('name')).trim()
                if (name.length < 2) throw new Error('Enter at least two characters.')
                await updateCurrentUserProfile({ name })
                await refetch()
                toast.success('Name updated.')
            } else {
                if (values.get('password') !== values.get('confirm')) throw new Error('New passwords must match.')
                const result = await authClient.changePassword({
                    currentPassword: String(values.get('current')),
                    newPassword: String(values.get('password')),
                    revokeOtherSessions: true,
                })
                if (result.error) throw new Error(result.error.message || 'Could not change password.')
                form.reset()
                toast.success('Password changed.')
            }
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not save changes.')
        } finally {
            setBusy('')
        }
    }
    async function logout() {
        setBusy('logout')
        try {
            const result = await authClient.signOut()
            if (result.error) throw new Error()
            router.replace('/login')
        } catch {
            toast.error('Could not log out.')
            setBusy('')
        }
    }
    if (!user)
        return (
            <div className='loading-pane' role='status'>
                Loading profile…
            </div>
        )
    return (
        <div className='profile-wrap'>
            <Link href='/' className='back-link'>
                <LuArrowLeft /> Workspace
            </Link>
            <div className='profile-title'>
                <h1>Profile</h1>
                <button className='quiet-btn' disabled={!!busy} onClick={logout}>
                    <LuLogOut />
                    Log out
                </button>
            </div>
            <div className='settings-panel'>
                <form onSubmit={(e) => submit(e, 'name')} className='settings-section'>
                    <h2>Display name</h2>
                    <label>
                        Name
                        <input
                            name='name'
                            autoComplete='name'
                            defaultValue={user.name}
                            minLength={2}
                            maxLength={100}
                            required
                        />
                    </label>
                    <button className='outline-btn' disabled={!!busy}>
                        {busy === 'name' ? 'Saving…' : 'Save name'}
                    </button>
                </form>
                <div className='settings-section'>
                    <h2>Email address</h2>
                    <p className='account-email'>{user.email}</p>
                </div>
                <form onSubmit={(e) => submit(e, 'password')} className='settings-section'>
                    <h2>Change password</h2>
                    <label>
                        Current password
                        <input name='current' type='password' autoComplete='current-password' required />
                    </label>
                    <label>
                        New password
                        <input
                            name='password'
                            type='password'
                            minLength={8}
                            maxLength={128}
                            autoComplete='new-password'
                            required
                        />
                    </label>
                    <label>
                        Confirm new password
                        <input name='confirm' type='password' autoComplete='new-password' required />
                    </label>
                    <button className='primary-btn' disabled={!!busy}>
                        {busy === 'password' ? 'Saving…' : 'Change password'}
                    </button>
                </form>
            </div>
        </div>
    )
}
