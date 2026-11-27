import { Suspense } from 'react'
import UserWorkspace from '@/components/monitor/UserWorkspace'
import { isNative } from '@/lib/native/platform'

export const metadata = { title: 'Workspace', robots: { index: false } }

// Static native exports need one concrete path; the web renders every account on demand.
export function generateStaticParams() {
    return isNative ? [{ userId: 'local' }] : []
}

export default function UserWorkspacePage() {
    return (
        <Suspense fallback={<div className='loading-pane'>Opening workspace…</div>}>
            <UserWorkspace />
        </Suspense>
    )
}
