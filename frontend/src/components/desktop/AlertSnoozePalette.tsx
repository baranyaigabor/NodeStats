'use client'

import { useEffectEvent, useMemo } from 'react'
import { toast } from 'sonner'
import { usePaletteProvider } from '@/components/palette/palette-context'
import type { PaletteProvider } from '@/components/palette/palette-types'
import { useAlertSnoozes } from './alert-snooze'
import { buildSnoozeEntries } from './alert-snooze-palette'

const SNOOZE_PROVIDER_ID = 'alert-snooze'

/**
 * Offers the one hour alert snooze in the command palette. It renders nothing and registers one provider for the
 * lifetime of the signed in or local desktop session.
 *
 * @param props.user Signed in account, if any.
 */
export default function AlertSnoozePalette({ user }: { user?: string }) {
    const { entries, quickSnooze, resume } = useAlertSnoozes(user)
    const everything = entries.find(({ scope }) => scope.kind === 'account')
    const snoozeAll = useEffectEvent(() =>
        quickSnooze([{ kind: 'account' }]).catch(() => toast.error('Could not update the snooze.')),
    )
    const resumeAll = useEffectEvent(() =>
        everything ? resume([everything]).catch(() => toast.error('Could not update the snooze.')) : undefined,
    )
    const everythingSnoozed = everything !== undefined
    const provider = useMemo<PaletteProvider>(
        () => ({
            id: SNOOZE_PROVIDER_ID,
            account: user ?? null,
            entries: buildSnoozeEntries({
                everythingSnoozed,
                snooze: () => void snoozeAll(),
                resume: () => void resumeAll(),
            }),
        }),
        [user, everythingSnoozed],
    )
    usePaletteProvider(provider)
    return null
}
