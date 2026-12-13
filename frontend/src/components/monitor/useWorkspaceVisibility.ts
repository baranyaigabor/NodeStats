import { useEffect, useState } from 'react'
import { desktopPlatform } from '@/lib/native/desktop'

export function useWorkspaceVisibility() {
    const [visible, setVisible] = useState(false)

    useEffect(() => {
        const platform = desktopPlatform()
        // Electron's unthrottled workspace can report a visible document while minimized.
        let windowVisible = !platform?.workspaceVisible || !platform.onWorkspaceVisible
        let receivedWindowEvent = false
        let disposed = false
        let unsubscribe: (() => void) | undefined
        const update = () => {
            if (!disposed) setVisible(windowVisible && document.visibilityState === 'visible')
        }

        document.addEventListener('visibilitychange', update)
        if (platform?.workspaceVisible && platform.onWorkspaceVisible) {
            unsubscribe = platform.onWorkspaceVisible((next) => {
                receivedWindowEvent = true
                windowVisible = next
                update()
            })
            const initialize = (next: boolean) => {
                if (!receivedWindowEvent) {
                    windowVisible = next
                    update()
                }
            }
            void platform.workspaceVisible().then(initialize, () => initialize(true))
        }
        update()

        return () => {
            disposed = true
            document.removeEventListener('visibilitychange', update)
            unsubscribe?.()
        }
    }, [])

    return visible
}
