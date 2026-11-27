'use client'

import { useEffect } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import Dashboard from './Dashboard'
import { workspaceHref } from '@/lib/auth-redirect'
import { isNative } from '@/lib/native/platform'
import { useSession } from '@/lib/use-session'

/** `/user/[userId]` only ever shows the signed-in account's own workspace. */
export default function UserWorkspace() {
    const { userId } = useParams<{ userId: string }>()
    const search = useSearchParams().toString()
    const router = useRouter()
    const { data: session } = useSession()
    const ownId = session?.user.id
    const matches = Boolean(ownId) && (ownId === userId || encodeURIComponent(ownId!) === userId)
    const ownWorkspace = isNative || matches

    useEffect(() => {
        if (!isNative && ownId && !matches) router.replace(workspaceHref(ownId) + (search ? `?${search}` : ''))
    }, [ownId, matches, search, router])

    if (!ownWorkspace)
        return (
            <div className='loading-pane' role='status'>
                Opening workspace…
            </div>
        )
    return <Dashboard />
}
