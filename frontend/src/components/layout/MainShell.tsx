'use client'

import { useEffect } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import AlertSnoozePalette from '@/components/desktop/AlertSnoozePalette'
import WebAlertRuntime from '@/components/desktop/WebAlertRuntime'
import Navbar from '@/components/layout/Navbar'
import { PaletteRoot } from '@/components/palette/palette-context'
import { loginPathFor } from '@/lib/auth-redirect'
import { isDesktop } from '@/lib/native/platform'
import { useSession } from '@/lib/use-session'

/** Signed-in application chrome shared by the workspace and account pages. */
export default function MainShell({ children }: { children: React.ReactNode }) {
    const { data: session, isPending } = useSession()
    const router = useRouter()
    const pathname = usePathname()
    const requiresLogin = !isDesktop || pathname.replace(/\/$/, '') === '/profile'
    const signedIn = Boolean(session?.user)

    useEffect(() => {
        if (!isPending && requiresLogin && !signedIn) router.replace(loginPathFor(pathname, window.location.search))
    }, [isPending, requiresLogin, signedIn, pathname, router])

    if (requiresLogin && (isPending || !signedIn)) return null

    return (
        <>
            {!isDesktop && session?.user.id && <WebAlertRuntime user={session.user.id} />}
            <Navbar />
            <PaletteRoot account={session?.user.id ?? null}>
                <AlertSnoozePalette user={session?.user.id} />
                <main>{children}</main>
            </PaletteRoot>
        </>
    )
}
