import { Suspense } from 'react'
import type { Metadata } from 'next'
import Dashboard from '@/components/monitor/Dashboard'
import Landing from '@/components/landing/Landing'
import MainShell from '@/components/layout/MainShell'
import { siteDescription, siteName } from '@/lib/constants'
import { isNative } from '@/lib/native/platform'

export const metadata: Metadata = isNative
    ? { title: 'Workspace' }
    : {
          title: { absolute: `${siteName} · Live hardware monitoring for every machine you own` },
          description: siteDescription,
          alternates: { canonical: '/' },
      }

export default function RootPage() {
    // The desktop app ships a static export whose entry point is the workspace itself.
    if (isNative)
        return (
            <MainShell>
                <div className='motion-page'>
                    <Suspense fallback={<div className='loading-pane'>Opening workspace…</div>}>
                        <Dashboard />
                    </Suspense>
                </div>
            </MainShell>
        )
    return <Landing />
}
