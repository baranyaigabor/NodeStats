import { toast } from 'sonner'

export function showWebAlert(title: string, body: string, openNode?: () => void) {
    const showToast = () =>
        toast(title, {
            description: body,
            action: openNode ? { label: 'Open node', onClick: openNode } : undefined,
        })

    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
            const notification = new Notification(title, { body, icon: '/nodestats.png' })
            notification.onerror = showToast
            if (openNode) {
                notification.onclick = () => {
                    window.focus()
                    notification.close()
                    openNode()
                }
            }
            return
        } catch {
            // Use an in-app alert if the browser cannot create a system notification.
        }
    }
    showToast()
}

export async function testWebAlert() {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        await Notification.requestPermission().catch(() => undefined)
    }
    showWebAlert('NodeStats', 'Notifications are working.')
}
