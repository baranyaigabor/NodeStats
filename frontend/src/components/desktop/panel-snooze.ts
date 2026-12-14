import type { DetailNotice, LocalAlertMuteScope, SnoozeEndpoint } from '@fullstack-starter/shared/workspace-panel'

export const SNOOZE_NOTICE_MS = 6000

const unlistedNode = 'This node is no longer listed.'
const allAlertsSnoozed: DetailNotice = { tone: 'info', text: 'Snoozed all alerts for 1 hour.' }

/** What the quick panel snooze needs to know about the workspace. */
export interface PanelSnoozeInput {
    /** Id the quick panel uses for this machine. */
    localNodeId: string
    /** Saves the one hour snooze of the scopes on this device and, when the account evaluates on the server, there too. */
    quickSnooze(scopes: readonly LocalAlertMuteScope[]): Promise<void>
    /** Looks up a listed node, with the id of its paired account copy when it is this machine. */
    describeNode(nodeId: string): { name: string; pairedId?: string } | undefined
}

/**
 * Lists the snooze scopes that cover the alerts of one node. This machine is known under its local id and, once
 * paired, under the id of its account copy, so both are covered.
 *
 * @param nodeId Node the user chose.
 * @param localNodeId Id the quick panel uses for this machine.
 * @param pairedId Id of the account copy of this machine, if it is paired.
 * @returns One node scope per id the node is known under.
 */
export function nodeSnoozeScopes(nodeId: string, localNodeId: string, pairedId?: string): LocalAlertMuteScope[] {
    const ids = nodeId === localNodeId && pairedId ? [localNodeId, pairedId] : [nodeId]
    return ids.map((id) => ({ kind: 'node', nodeId: id }))
}

/**
 * Builds the destination of the `Snooze 1h` button. It snoozes through the shared helper the notification bell uses, so
 * the device evaluator, the inbox and, for server evaluated accounts, the server delivery all honor it. Without a node
 * every alert is snoozed, with a node only the alerts of that node.
 *
 * @param input Workspace facts and the shared snooze helper.
 * @returns An endpoint that reports what it snoozed.
 */
export function createPanelSnooze({ localNodeId, quickSnooze, describeNode }: PanelSnoozeInput): SnoozeEndpoint {
    return {
        available: true,
        async run({ nodeId }) {
            if (nodeId === undefined) {
                await quickSnooze([{ kind: 'account' }])
                return allAlertsSnoozed
            }
            const node = describeNode(nodeId)
            if (!node) throw new Error(unlistedNode)
            await quickSnooze(nodeSnoozeScopes(nodeId, localNodeId, node.pairedId))
            return { tone: 'info', text: `Snoozed ${node.name} for 1 hour.` }
        },
    }
}

/** A message that disappears by itself, so the footer never keeps an outdated result. */
export interface TransientNotice {
    current(): DetailNotice | undefined
    show(notice: DetailNotice): void
    dispose(): void
}

/**
 * Holds one notice for a limited time and reports every change.
 *
 * @param onChange Called after the notice appears or expires.
 * @param ttlMs How long a notice stays.
 * @param setTimer Starts a timer, injectable for tests.
 * @param clearTimer Cancels a timer, injectable for tests.
 * @returns The notice holder. Disposing it cancels the pending expiry.
 */
export function createTransientNotice(
    onChange: () => void,
    ttlMs = SNOOZE_NOTICE_MS,
    setTimer: (callback: () => void, delayMs: number) => unknown = (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle: unknown) => void = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
): TransientNotice {
    let notice: DetailNotice | undefined
    let timer: unknown

    function expire() {
        timer = undefined
        notice = undefined
        onChange()
    }

    return {
        current: () => notice,
        show(next) {
            if (timer !== undefined) clearTimer(timer)
            notice = next
            timer = setTimer(expire, ttlMs)
            onChange()
        },
        dispose() {
            if (timer !== undefined) clearTimer(timer)
            timer = undefined
            notice = undefined
        },
    }
}
