import { capabilityForCommand, type ControlCommandRequest, type SupportedCommandKind } from '@fullstack-starter/shared'
import { eligibleWorkload } from '../workload-actions.js'
import { capabilityRefusal, missingRefusal, offlineRefusal, targetRefusal } from './capability-errors.js'
import {
    buildNodeControlState,
    nodeCapabilityStatus,
    tasksSupported,
    type NodeControlRow,
    type NodeControlState,
} from './node-control-state.js'

const TASK_OFFLINE = 'Task Manager is offline or disabled'
const WORKLOAD_OFFLINE = 'Workload controls are disabled or the host is offline'
const UPDATE_OFFLINE = 'Updates need an agent that is connected over the control channel'

const OFFLINE_MESSAGES: Record<SupportedCommandKind, string> = {
    processForceQuit: TASK_OFFLINE,
    workloadAction: WORKLOAD_OFFLINE,
    workloadLogs: WORKLOAD_OFFLINE,
    selfUpdate: UPDATE_OFFLINE,
}

/** Message for a node that cannot take this kind of command at all, matching the original endpoints. */
export function unsupportedNodeMessage(request: Pick<ControlCommandRequest, 'kind'>): string {
    return request.kind === 'processForceQuit' ? 'Task Manager is unavailable for this node' : 'Workload host not found'
}

function labelOf(row: NodeControlRow, state: NodeControlState, request: ControlCommandRequest): string {
    switch (request.kind) {
        case 'processForceQuit': {
            if (!state.taskSnapshotFresh) throw offlineRefusal(TASK_OFFLINE)
            const found = row.task_state?.processes.find(
                ({ pid, started, canQuit }) => pid === request.args.pid && started === request.args.started && canQuit,
            )
            if (!found) throw targetRefusal('This process is no longer available to force quit')
            return found.name
        }
        case 'workloadAction':
        case 'workloadLogs': {
            const operation = request.kind === 'workloadLogs' ? 'logs' : request.args.operation
            if (!eligibleWorkload(row.metrics, { target: request.args.target, operation })) {
                throw targetRefusal('This workload action is unavailable')
            }
            return ''
        }
        case 'selfUpdate':
            if (!state.connected) throw offlineRefusal(UPDATE_OFFLINE)
            return request.args.version ?? request.args.channel ?? ''
        default: {
            const unreachable: never = request
            return unreachable
        }
    }
}

/**
 * Decides whether a node takes a new command right now. Throws the refusal with the most precise reason:
 * unsupported node, capability gate, unreachable node, then the target itself. Returns the display label.
 */
export function admitCommand(row: NodeControlRow | undefined, request: ControlCommandRequest, now: number): string {
    if (!row || (request.kind !== 'selfUpdate' && !tasksSupported(row))) {
        throw missingRefusal(unsupportedNodeMessage(request))
    }
    const state = buildNodeControlState(row, now)
    const status = nodeCapabilityStatus(state, now)
    const capability = capabilityForCommand(request)
    if (!status.effective[capability]) throw capabilityRefusal(status.reasons[capability] ?? 'unknown', capability)
    if (!state.connected && !state.lastSeenFresh) {
        throw offlineRefusal(OFFLINE_MESSAGES[request.kind])
    }
    return labelOf(row, state, request)
}
