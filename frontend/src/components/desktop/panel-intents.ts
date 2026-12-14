import { quickPanelSnooze, type DetailNotice, type SnoozeEndpoint } from '@fullstack-starter/shared/workspace-panel'
import type { PanelIntent } from '@/lib/native/desktop'
import type { DetailsSession } from './panel-details'

/** What the workspace window does for the intents of the quick panel. */
export interface PanelIntentActions {
    quitProcess(nodeId: string, pid: number, started: string): Promise<DetailNotice>
    restartTarget(nodeId: string, target: string): Promise<DetailNotice>
    changePin(nodeId: string, pinned: boolean): void
    snooze: SnoozeEndpoint
    reportSnooze(notice: DetailNotice): void
}

/** The subscriptions of the desktop bridge the quick panel intents depend on. */
export interface PanelIntentSource {
    onIntent(listener: (intent: PanelIntent) => void): () => void
    onPanelVisible?(listener: (visible: boolean) => void): () => void
}

const snoozeFailed: DetailNotice = { tone: 'error', text: 'Could not snooze alerts.' }

/**
 * Runs the snooze the panel asked for and reports its outcome, success or failure, back to the panel.
 *
 * @param actions Actions behind the intents.
 * @param nodeId Node to snooze, or nothing for every alert.
 */
async function snooze(actions: PanelIntentActions, nodeId: string | undefined): Promise<void> {
    const notice = await actions.snooze.run(quickPanelSnooze(nodeId)).catch(() => snoozeFailed)
    actions.reportSnooze(notice)
}

/**
 * Connects the quick panel to the workspace window: card, Kill, Restart and pin intents drive the details session,
 * and hiding the panel stops it, so a hidden panel never keeps requests running.
 *
 * @param input Bridge subscriptions, the details session and the actions behind the intents.
 * @returns A function that disconnects the panel and stops the session.
 */
export function connectPanelIntents({
    source,
    session,
    actions,
}: {
    source: PanelIntentSource
    session: DetailsSession
    actions: PanelIntentActions
}): () => void {
    const stopIntents = source.onIntent((intent) => {
        switch (intent.kind) {
            case 'details':
                session.open(intent.nodeId)
                return
            case 'kill':
                void session.run(intent.nodeId, () => actions.quitProcess(intent.nodeId, intent.pid, intent.started))
                return
            case 'restart':
                void session.run(intent.nodeId, () => actions.restartTarget(intent.nodeId, intent.target))
                return
            case 'pin':
                actions.changePin(intent.nodeId, intent.pinned)
                return
            case 'snooze':
                if (actions.snooze.available) void snooze(actions, intent.nodeId)
                return
            default: {
                const unreachable: never = intent
                return unreachable
            }
        }
    })
    const stopVisibility = source.onPanelVisible?.((visible) => {
        if (!visible) session.stop()
    })
    return () => {
        stopIntents()
        stopVisibility?.()
        session.stop()
    }
}
