import { Suspense } from 'react'
import WorkspaceRedirect from '@/components/monitor/WorkspaceRedirect'

export const metadata = { title: 'Workspace', robots: { index: false } }

export default function UserIndexPage() {
    return (
        <Suspense fallback={<div className='loading-pane'>Opening workspace…</div>}>
            <WorkspaceRedirect />
        </Suspense>
    )
}
