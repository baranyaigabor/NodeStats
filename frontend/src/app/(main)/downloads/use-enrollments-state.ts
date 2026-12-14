'use client'

import { useCallback, useEffect, useState } from 'react'
import type { Enrollment, EnrollmentCreate, EnrollmentCreated } from '@fullstack-starter/shared'
import { apiErrorMessage } from '@/lib/api/errors'
import { useSession } from '@/lib/use-session'
import { createEnrollment, fetchPendingEnrollments, revokeEnrollment } from './enrollment-client'

const CLOCK_INTERVAL_MS = 1000

/** The enrollments of the signed-in account together with the actions that change them. */
export type EnrollmentsState = {
    signedIn: boolean
    now: number
    pending: Enrollment[]
    created: Readonly<Record<string, EnrollmentCreated>>
    busy: boolean
    error: EnrollmentFailure | null
    generate: (slot: string, input: EnrollmentCreate) => Promise<void>
    revoke: (id: string, slot: string | null) => Promise<void>
}

/** A failed request and the install panel that should show it. `null` means the shared pending list. */
export type EnrollmentFailure = { slot: string | null; message: string }

/**
 * Tracks the pending enrollments and the freshly generated tokens of the downloads page.
 * Generated tokens are kept per install tab, because an enrollment can be bound to one platform.
 */
export function useEnrollmentsState(): EnrollmentsState {
    const { data } = useSession()
    const signedIn = Boolean(data?.user)
    const [pending, setPending] = useState<Enrollment[]>([])
    const [created, setCreated] = useState<Record<string, EnrollmentCreated>>({})
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<EnrollmentFailure | null>(null)
    const [now, setNow] = useState(() => Date.now())
    const hasCreated = Object.keys(created).length > 0

    const reload = useCallback(async () => {
        try {
            setPending(await fetchPendingEnrollments())
        } catch (failure) {
            setError({
                slot: null,
                message: apiErrorMessage(failure, 'The pending install commands could not be loaded.'),
            })
        }
    }, [])

    useEffect(() => {
        if (signedIn) void reload()
    }, [signedIn, reload])

    useEffect(() => {
        if (!hasCreated && pending.length === 0) return
        const timer = window.setInterval(() => setNow(Date.now()), CLOCK_INTERVAL_MS)
        return () => window.clearInterval(timer)
    }, [hasCreated, pending.length])

    const generate = useCallback(
        async (slot: string, input: EnrollmentCreate) => {
            setBusy(true)
            setError(null)
            try {
                const enrollment = await createEnrollment(input)
                setNow(Date.now())
                setCreated((current) => ({ ...current, [slot]: enrollment }))
                await reload()
            } catch (failure) {
                setError({ slot, message: apiErrorMessage(failure, 'The install command could not be generated.') })
            } finally {
                setBusy(false)
            }
        },
        [reload],
    )

    const revoke = useCallback(
        async (id: string, slot: string | null) => {
            setBusy(true)
            setError(null)
            try {
                await revokeEnrollment(id)
                setCreated((current) =>
                    Object.fromEntries(Object.entries(current).filter(([, enrollment]) => enrollment.id !== id)),
                )
                await reload()
            } catch (failure) {
                setError({ slot, message: apiErrorMessage(failure, 'The install command could not be revoked.') })
            } finally {
                setBusy(false)
            }
        },
        [reload],
    )

    return { signedIn, now, pending, created, busy, error, generate, revoke }
}
