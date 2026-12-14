import type { PaletteAvailability, PaletteEntry } from '@/components/palette/palette-types'

const ENABLED: PaletteAvailability = { enabled: true }

/** What the snooze palette entry needs from the alert snooze helper. */
export interface SnoozePaletteSource {
    /** Whether every alert of the account or device is snoozed right now. */
    everythingSnoozed: boolean
    snooze(): void
    resume(): void
}

const SNOOZE_KEYWORDS = ['snooze', 'mute', 'pause', 'alerts', '1h', 'gaming', 'maintenance'] as const
const RESUME_KEYWORDS = ['resume', 'unmute', 'unsnooze', 'alerts'] as const

/**
 * Builds the palette entry that pauses alerts for one hour, or resumes them while everything is snoozed. Both go
 * through the same helper as the notification bell and the quick panel.
 *
 * @param source Snooze state and the actions behind the entry.
 * @returns The single alert snooze entry.
 */
export function buildSnoozeEntries({ everythingSnoozed, snooze, resume }: SnoozePaletteSource): PaletteEntry[] {
    const common = {
        kind: 'action',
        icon: 'snooze',
        subtitle: 'Alerts',
        availability: () => ENABLED,
    } as const
    return [
        everythingSnoozed
            ? { ...common, id: 'action:resume-alerts', title: 'Resume alerts', keywords: RESUME_KEYWORDS, run: resume }
            : {
                  ...common,
                  id: 'action:snooze-alerts',
                  title: 'Snooze alerts for 1 hour',
                  keywords: SNOOZE_KEYWORDS,
                  run: snooze,
              },
    ]
}
