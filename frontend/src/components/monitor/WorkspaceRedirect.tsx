'use client'

import { useEffect } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { workspaceHref } from '@/lib/auth-redirect'
import { useSession } from '@/lib/use-session'

/** Resolves `/user` to the signed-in account's workspace, keeping `?node=` and `?connect=` intents. */
export default function WorkspaceRedirect() {
    const search = useSearchParams().toString()
    const router = useRouter()
    const userId = useSession().data?.user.id

    useEffect(() => {
        if (userId) router.replace(workspaceHref(userId) + (search ? `?${search}` : ''))
    }, [userId, search, router])

    return (
        <div className='loading-pane' role='status'>
            Opening workspace…
        </div>
    )
}
