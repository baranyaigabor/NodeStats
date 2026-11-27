'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card'
import { apiRequest } from '@/lib/api/api-helper'
import { apiErrorMessage } from '@/lib/api/errors'
import { apiUrl } from '@/lib/api/url'
import { workspaceHref } from '@/lib/auth-redirect'
import { useSession } from '@/lib/use-session'
import { NativeWebHandoffConsumeResponseSchema } from '@fullstack-starter/shared'

export default function NativeHandoff() {
    const { data, isPending } = useSession()
    const started = useRef(false)
    const [failed, setFailed] = useState(false)
    const [error, setError] = useState('')

    useEffect(() => {
        if (started.current) return
        started.current = true
        const code = new URLSearchParams(window.location.hash.slice(1)).get('code')
        if (window.location.hash) window.history.replaceState(null, '', '/native/handoff')
        if (!code || !/^[a-f0-9]{64}$/.test(code)) {
            setError('Sign-in link is missing or invalid. Please log in to continue.')
            setFailed(true)
            return
        }
        let active = true
        void apiRequest(apiUrl('/native-auth/web-handoff/consume'), NativeWebHandoffConsumeResponseSchema, {
            method: 'POST',
            body: JSON.stringify({ code }),
        })
            .then(({ userId }) => {
                if (active) window.location.replace(workspaceHref(userId))
            })
            .catch((cause) => {
                if (!active) return
                setError(apiErrorMessage(cause, 'This sign-in link expired or has already been used.'))
                setFailed(true)
            })
        return () => {
            active = false
        }
    }, [])

    useEffect(() => {
        if (failed && !isPending && data?.user.id) window.location.replace(workspaceHref(data.user.id))
    }, [failed, isPending, data?.user.id])

    return (
        <Card>
            <CardHeader>
                <h1 data-slot='card-title'>{failed ? 'Could not open workspace' : 'Signing you in…'}</h1>
                <CardDescription>
                    {failed
                        ? 'Your desktop handoff link could not be completed.'
                        : 'Connecting your NodeStats web session…'}
                </CardDescription>
            </CardHeader>
            <CardContent className='flex flex-col gap-4'>
                {error && (
                    <p className='account-message' role='alert'>
                        {error}
                    </p>
                )}
                {failed && !data?.user.id && (
                    <Button className='account-action' asChild>
                        <Link href='/login'>Log in</Link>
                    </Button>
                )}
            </CardContent>
        </Card>
    )
}
