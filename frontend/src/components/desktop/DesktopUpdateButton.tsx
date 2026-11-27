'use client'

import { useEffect, useState } from 'react'
import { LuDownload, LuPackageCheck } from 'react-icons/lu'
import { toast } from 'sonner'
import { desktopPlatform, type DesktopUpdateStatus } from '@/lib/native/desktop'

export default function DesktopUpdateButton() {
    const [update, setUpdate] = useState<DesktopUpdateStatus>({ status: 'idle' })
    useEffect(() => {
        const platform = desktopPlatform()
        if (!platform?.updateStatus || !platform.onUpdateStatus) return
        let initial = true
        const dispose = platform.onUpdateStatus((status) => {
            initial = false
            setUpdate(status)
            if ('message' in status && status.message) toast.error(status.message)
        })
        void platform
            .updateStatus()
            .then((status) => {
                if (initial) setUpdate(status)
            })
            .catch(() => undefined)
        return () => {
            initial = false
            dispose()
        }
    }, [])

    if (update.status === 'idle') return null
    const downloading = update.status === 'downloading'
    const installing = update.status === 'installing'
    const ready = update.status === 'ready'
    const label = downloading
        ? `Downloading ${update.progress}%`
        : installing
          ? 'Installing…'
          : ready
            ? 'Install update'
            : 'Download update'
    const Icon = ready || installing ? LuPackageCheck : LuDownload
    return (
        <span className='desktop-update-control'>
            <button
                type='button'
                className='nav-account desktop-update-button'
                title={`NodeStats ${update.version}`}
                disabled={downloading || installing}
                aria-busy={downloading || installing}
                onClick={() => {
                    const platform = desktopPlatform()
                    const action = ready ? platform?.installUpdate : platform?.downloadUpdate
                    void action?.().catch(() => toast.error('Could not continue with the update. Try again.'))
                }}
            >
                <Icon aria-hidden='true' />
                {label}
            </button>
            {downloading && (
                <progress
                    className='desktop-update-progress'
                    aria-label='Update download progress'
                    max={100}
                    value={update.progress}
                />
            )}
        </span>
    )
}
