import {
    capabilityForCommand,
    type ControlCommandRequest,
    type MonitorTaskList,
    type SupportedCommandKind,
} from '@fullstack-starter/shared'
import { eligibleWorkload } from '../workload-actions.js'
import { capabilityRefusal, missingRefusal, offlineRefusal, targetRefusal } from './capability-errors.js'
import { needsControlChannel } from './command-types.js'
import {
    buildNodeControlState,
    nodeCapabilityStatus,
    tasksSupported,
    type NodeControlRow,
    type NodeControlState,
} from './node-control-state.js'

const TASK_OFFLINE = 'Task Manager is offline or disabled'
const WORKLOAD_OFFLINE = 'Workload controls are disabled or the host is offline'
const CHANNEL_OFFLINE = 'The agent is not connected over the control channel'
const UPDATE_OFFLINE = 'Updates need an agent that is connected over the control channel'

const OFFLINE_MESSAGES: Record<SupportedCommandKind, string> = {
    processForceQuit: TASK_OFFLINE,
    processAction: CHANNEL_OFFLINE,
    processDetails: CHANNEL_OFFLINE,
    workloadAction: WORKLOAD_OFFLINE,
    workloadLogs: WORKLOAD_OFFLINE,
    selfUpdate: UPDATE_OFFLINE,
    runBenchmark: CHANNEL_OFFLINE,
    cancelBenchmark: CHANNEL_OFFLINE,
    cleanup: CHANNEL_OFFLINE,
    startupItemAction: CHANNEL_OFFLINE,
}

/** Message for a node that cannot take this kind of command at all, matching the original endpoints. */
export function unsupportedNodeMessage(request: Pick<ControlCommandRequest, 'kind'>): string {
    switch (request.kind) {
        case 'processForceQuit':
        case 'processAction':
        case 'processDetails':
            return 'Task Manager is unavailable for this node'
        case 'workloadAction':
        case 'workloadLogs':
        case 'selfUpdate':
            return 'Workload host not found'
        case 'runBenchmark':
        case 'cancelBenchmark':
            return 'Benchmarks are unavailable for this node'
        case 'cleanup':
            return 'Cleanup is unavailable for this node'
        case 'startupItemAction':
            return 'Startup items are unavailable for this node'
        default: {
            const unreachable: never = request.kind
            return unreachable
        }
    }
}

function labelOf(
    row: NodeControlRow,
    state: NodeControlState,
    request: ControlCommandRequest,
    taskList?: MonitorTaskList | null,
): string {
    switch (request.kind) {
        case 'processForceQuit':
        case 'processAction': {
            if (!state.taskSnapshotFresh && !taskList) throw offlineRefusal(TASK_OFFLINE)
            const found =
                row.task_state?.processes.find(
                    ({ pid, started, canQuit }) =>
                        pid === request.args.pid && started === request.args.started && canQuit,
                ) ??
                taskList?.processes.find(
                    ({ pid, started, canQuit }) =>
                        pid === request.args.pid && started === request.args.started && canQuit,
                )
            if (!found) {
                throw targetRefusal(
                    request.kind === 'processAction'
                        ? 'This process is no longer available for this action'
                        : 'This process is no longer available to force quit',
                )
            }
            return found.name
        }
        case 'processDetails': {
            if (!state.taskSnapshotFresh && !taskList) throw offlineRefusal(TASK_OFFLINE)
            const found =
                row.task_state?.processes.find(
                    ({ pid, started }) => pid === request.args.pid && started === request.args.started,
                ) ??
                taskList?.processes.find(
                    ({ pid, started }) => pid === request.args.pid && started === request.args.started,
                )
            if (!found) {
                throw targetRefusal('This process is no longer available to inspect')
            }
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
        case 'runBenchmark':
            return 'Benchmark'
        case 'cancelBenchmark':
            return 'Benchmark cancellation'
        case 'cleanup':
            return 'Cleanup'
        case 'startupItemAction':
            return request.args.id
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
export function admitCommand(
    row: NodeControlRow | undefined,
    request: ControlCommandRequest,
    now: number,
    taskList?: MonitorTaskList | null,
): string {
    if (!row || (request.kind !== 'selfUpdate' && !tasksSupported(row))) {
        throw missingRefusal(unsupportedNodeMessage(request))
    }
    const state = buildNodeControlState(row, now)
    const status = nodeCapabilityStatus(state, now)
    const capability = capabilityForCommand(request)
    if (capability !== null && !status.effective[capability]) {
        throw capabilityRefusal(status.reasons[capability] ?? 'unknown', capability)
    }
    if (needsControlChannel(request.kind) && !state.connected) throw offlineRefusal(OFFLINE_MESSAGES[request.kind])
    if (!state.connected && !state.lastSeenFresh) {
        throw offlineRefusal(OFFLINE_MESSAGES[request.kind])
    }
    return labelOf(row, state, request, taskList)
}
