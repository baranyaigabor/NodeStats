'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { desktopPlatform, type TrayStatus } from '@/lib/native/desktop'

const GNOME_HINT =
    'No system tray host is running, so the NodeStats tray icon is hidden. On GNOME, install and enable the AppIndicator and KStatusNotifierItem Support extension to show it.'
const GENERIC_HINT = 'The system tray icon could not be created on this system.'
const FALLBACK_HINT =
    ' You can still open the quick panel with the button below, the keyboard shortcut or the NodeStats menu.'

/**
 * Explains why the tray icon is not visible and how to reach the quick panel without it.
 *
 * @param status Tray state reported by the desktop shell.
 * @returns The explanation, or an empty string when the icon is visible.
 */
export function trayHint(status: TrayStatus | undefined): string {
    if (!status || status.iconVisible) return ''
    return (status.host === 'missing' ? GNOME_HINT : GENERIC_HINT) + FALLBACK_HINT
}

/**
 * Offers a way to open the quick panel that does not depend on the system tray, and explains a missing tray icon.
 *
 * @returns The controls, or nothing when the desktop shell predates the quick panel bridge.
 */
export function TrayControls() {
    const platform = desktopPlatform()
    const [status, setStatus] = useState<TrayStatus>()

    useEffect(() => {
        if (!platform?.trayStatus) return
        let active = true
        void platform
            .trayStatus()
            .then((next) => {
                if (active) setStatus(next)
            })
            .catch(() => undefined)
        return () => {
            active = false
        }
    }, [platform])

    if (!platform?.openQuickPanel) return null
    const hint = trayHint(status)

    return (
        <div className='grid gap-2 text-sm'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <span>Open the quick panel from here when the tray icon is out of reach.</span>
                <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    onClick={() =>
                        void platform.openQuickPanel?.().catch(() => toast.error('Could not open the quick panel.'))
                    }
                >
                    Open quick panel
                </Button>
            </div>
            {hint && (
                <p role='status' className='text-muted-foreground'>
                    {hint}
                </p>
            )}
        </div>
    )
}
