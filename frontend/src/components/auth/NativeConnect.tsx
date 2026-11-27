'use client'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useState } from 'react'
import { parseApiResponse } from '@/lib/api/api-helper'
import { authorizeNativeAuth } from '@/lib/api/generated/client'
import { apiErrorMessage } from '@/lib/api/errors'
import { useSession } from '@/lib/use-session'
import { usePublicConfig } from '@/lib/public-config'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card'
import { NativeCallbackResponseSchema } from '@fullstack-starter/shared'

export default function NativeConnect() {
    const flow = useSearchParams().get('flow')
    const { data, isPending } = useSession()
    const config = usePublicConfig()
    const [callback, setCallback] = useState<string>()
    const [error, setError] = useState('')
    const [pending, setPending] = useState(false)
    if (!flow || !/^[a-f0-9]{64}$/.test(flow)) return <p>Invalid app sign-in link.</p>
    const returnTo = `/native/connect?flow=${flow}`
    async function authorize() {
        setPending(true)
        setError('')
        try {
            if (!flow) throw new Error('Missing app sign-in request')
            const { callbackUrl } = parseApiResponse(await authorizeNativeAuth({ flow }), NativeCallbackResponseSchema)
            if (new URL(callbackUrl).protocol !== `${config?.native?.scheme}:`)
                throw new Error('Invalid application callback')
            setCallback(callbackUrl)
        } catch (e) {
            setError(apiErrorMessage(e, 'Could not authorize app'))
        } finally {
            setPending(false)
        }
    }
    return (
        <Card>
            <CardHeader>
                <h1 data-slot='card-title'>Sign in to the app</h1>
                <CardDescription>Continue if you started this request in NodeStats.</CardDescription>
            </CardHeader>
            <CardContent className='flex flex-col gap-4'>
                {isPending ? (
                    <p>Checking your account…</p>
                ) : !data ? (
                    <>
                        <Button className='account-action' asChild>
                            <Link href={`/login?${new URLSearchParams({ redirectTo: returnTo })}`}>
                                Log in to continue
                            </Link>
                        </Button>
                        <Button variant='outline' className='account-secondary' asChild>
                            <Link href={`/register?${new URLSearchParams({ redirectTo: returnTo })}`}>
                                Create an account
                            </Link>
                        </Button>
                    </>
                ) : (
                    <>
                        <p>Continue as {data.user.email}</p>
                        {callback ? (
                            <Button className='account-action' asChild>
                                <a href={callback}>Open app</a>
                            </Button>
                        ) : (
                            <Button
                                className='account-action'
                                disabled={pending || !config?.native?.enabled}
                                onClick={authorize}
                            >
                                Authorize app
                            </Button>
                        )}
                    </>
                )}
                {error && (
                    <p className='account-message' role='alert'>
                        {error}
                    </p>
                )}
            </CardContent>
        </Card>
    )
}
