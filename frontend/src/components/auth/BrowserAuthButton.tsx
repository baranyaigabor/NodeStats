'use client'

import { useState } from 'react'
import { LuArrowRight, LuLoaderCircle } from 'react-icons/lu'
import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api/errors'
import { beginNativeSignIn } from '@/lib/native/auth'

export default function BrowserAuthButton({ page }: { page: 'login' | 'register' }) {
    const [error, setError] = useState('')
    const [pending, setPending] = useState(false)

    async function openBrowser() {
        setPending(true)
        setError('')
        try {
            await beginNativeSignIn(page)
        } catch (error) {
            setError(apiErrorMessage(error, 'Could not open the account form. Please try again.'))
        } finally {
            setPending(false)
        }
    }

    return (
        <div className='flex flex-col gap-3'>
            <Button className='account-action account-browser-action' disabled={pending} onClick={openBrowser}>
                {pending ? 'Opening…' : page === 'login' ? 'Log in with email' : 'Create account'}
                {pending ? <LuLoaderCircle aria-hidden className='animate-spin' /> : <LuArrowRight aria-hidden />}
            </Button>
            {error && (
                <p className='account-message' role='alert'>
                    {error}
                </p>
            )}
        </div>
    )
}
