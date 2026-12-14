import { LOG_STREAM_FEATURE } from '@fullstack-starter/shared'
import type { AgentConnection } from '../control/agent-connection.js'
import { capabilityRefusal, missingRefusal, offlineRefusal, targetRefusal } from '../control/capability-errors.js'
import {
    buildNodeControlState,
    nodeCapabilityStatus,
    tasksSupported,
    type NodeControlRow,
} from '../control/node-control-state.js'
import { eligibleWorkload } from '../workload-actions.js'
import { logStreamUnsupportedRefusal } from './log-errors.js'

const OFFLINE = 'The agent is not connected over the control channel'

/**
 * Whether the permission `logRead` is effective on the node right now. A node that was deleted or moved to another
 * account has no permission for the stream of the previous owner.
 *
 * @param row The stored node, or `undefined` when it does not exist.
 * @param userId The account that owns the stream.
 * @param now The current time in epoch milliseconds.
 * @returns `true` when the stream may continue.
 */
export function logReadAllowed(row: NodeControlRow | undefined, userId: string, now: number): boolean {
    if (!row || row.user_id !== userId) return false
    return nodeCapabilityStatus(buildNodeControlState(row, now), now).effective.logRead
}

/**
 * Decides whether a new stream may open. Throws the refusal with the most precise reason: unknown node,
 * the `logRead` permission, an agent that is not connected or cannot stream, then the target itself.
 *
 * @param row The stored node of the account, or `undefined` when the account has no such node.
 * @param target The workload to stream.
 * @param now The current time in epoch milliseconds.
 * @param connection The control connection of the node held by this process, if any.
 * @returns The connection to send the subscription over.
 */
export function admitLogStream(
    row: NodeControlRow | undefined,
    target: string,
    now: number,
    connection: AgentConnection | undefined,
): AgentConnection {
    if (!row || !tasksSupported(row)) throw missingRefusal('Workload host not found')
    const status = nodeCapabilityStatus(buildNodeControlState(row, now), now)
    if (!status.effective.logRead) throw capabilityRefusal(status.reasons.logRead ?? 'unknown', 'logRead')
    if (!connection?.ready || !connection.isOpen) throw offlineRefusal(OFFLINE)
    if (!connection.features.has(LOG_STREAM_FEATURE)) throw logStreamUnsupportedRefusal()
    if (!eligibleWorkload(row.metrics, { target, operation: 'logs' })) {
        throw targetRefusal('This workload cannot be streamed')
    }
    return connection
}
