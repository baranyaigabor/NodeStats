import { Injectable } from '@nestjs/common'
import type { PoolClient } from 'pg'
import type {
    ControlResultStatus,
    MonitorMetric,
    MonitorSample,
    NodeCapabilityStatus,
    WorkloadOperation,
} from '@fullstack-starter/shared'
import { CommandStore } from './command-store.js'
import { FailureCode, HTTP_COMMAND_KINDS, type CommandRecord } from './command-types.js'
import {
    HTTP_FALLBACK_AFTER_MS,
    MAX_ACTIVE_COMMANDS_PER_NODE,
    SWEEP_BATCH,
    executionTimeoutMs,
} from './control.constants.js'
import { deliveryDenial } from './delivery-policy.js'
import { eligibleWorkload } from '../workload-actions.js'

type HttpCommand = Extract<CommandRecord, { kind: 'processForceQuit' | 'workloadAction' | 'workloadLogs' }>

function isHttpCommand(command: CommandRecord): command is HttpCommand {
    return HTTP_COMMAND_KINDS.includes(command.kind)
}

type TaskReport = NonNullable<MonitorSample['tasks']>
type WorkloadReport = NonNullable<MonitorSample['workloadControl']>

/** What the HTTP ingest knows about the node at the moment of one sample. */
export type ExchangeInput = {
    nodeId: string
    now: Date
    taskReport?: TaskReport
    workloadReport?: WorkloadReport
    metrics: MonitorMetric[]
    capability: NodeCapabilityStatus
    connected: boolean
}

/** Commands and log excerpts handed back to the ingest, in the response shape of the original HTTP flow. */
export type ExchangeOutput = {
    task?: { id: string; pid: number; started: string }
    workloadCommand?: { id: string; operation: WorkloadOperation; target: string }
    logExcerpt?: { id: string; logs: string }
}

/** Whether a queued command can be handed over with the current sample. */
export type DeliveryPlan = 'deliver' | 'reject' | 'wait'

const TASK_RESULTS: Record<NonNullable<TaskReport['result']>['status'], ControlResultStatus> = {
    stopped: 'succeeded',
    unavailable: 'unavailable',
    failed: 'failed',
}

const WORKLOAD_RESULTS: Record<NonNullable<WorkloadReport['result']>['status'], ControlResultStatus> = {
    done: 'succeeded',
    unavailable: 'unavailable',
    failed: 'failed',
}

/** Decides whether a queued force quit may be delivered: the process must still be running and quittable. */
export function planProcessDelivery(
    command: Extract<CommandRecord, { kind: 'processForceQuit' }>,
    report: TaskReport | undefined,
): DeliveryPlan {
    if (!report) return 'wait'
    const found = report.processes.some(
        ({ pid, started, canQuit }) => pid === command.args.pid && started === command.args.started && canQuit,
    )
    return found ? 'deliver' : 'reject'
}

/** Decides whether a queued workload command may be delivered: the target must offer the operation. */
export function planWorkloadDelivery(
    command: Extract<CommandRecord, { kind: 'workloadAction' | 'workloadLogs' }>,
    report: WorkloadReport | undefined,
    metrics: MonitorMetric[],
): DeliveryPlan {
    if (!report) return 'wait'
    const operation = command.kind === 'workloadLogs' ? 'logs' : command.args.operation
    return eligibleWorkload(metrics, { target: command.args.target, operation }) ? 'deliver' : 'reject'
}

function planFor(command: HttpCommand, input: ExchangeInput): DeliveryPlan {
    switch (command.kind) {
        case 'processForceQuit':
            return planProcessDelivery(command, input.taskReport)
        case 'workloadAction':
        case 'workloadLogs':
            return planWorkloadDelivery(command, input.workloadReport, input.metrics)
        default: {
            const unreachable: never = command
            return unreachable
        }
    }
}

function slotTaken(command: HttpCommand, output: ExchangeOutput): boolean {
    return command.kind === 'processForceQuit' ? output.task !== undefined : output.workloadCommand !== undefined
}

function offered(command: HttpCommand): Pick<ExchangeOutput, 'task' | 'workloadCommand'> {
    switch (command.kind) {
        case 'processForceQuit':
            return { task: { id: command.id, pid: command.args.pid, started: command.args.started } }
        case 'workloadAction':
            return {
                workloadCommand: { id: command.id, operation: command.args.operation, target: command.args.target },
            }
        case 'workloadLogs':
            return { workloadCommand: { id: command.id, operation: 'logs', target: command.args.target } }
        default: {
            const unreachable: never = command
            return unreachable
        }
    }
}

/**
 * The HTTP fallback of the command channel. It runs inside the ingest transaction, takes the results the
 * agent reports with its sample, and hands queued commands over in the ingest response. It shares the
 * command store, the lifecycle and the capability gate with the WebSocket path.
 */
@Injectable()
export class HttpExchange {
    constructor(private readonly store: CommandStore) {}

    async run(client: PoolClient, input: ExchangeInput): Promise<ExchangeOutput> {
        const output: ExchangeOutput = {}
        await this.acceptResults(client, input, output)
        await this.store.sweepDue(client, input.now, SWEEP_BATCH, input.nodeId)
        await this.deliver(client, input, output)
        return output
    }

    private async acceptResults(client: PoolClient, input: ExchangeInput, output: ExchangeOutput): Promise<void> {
        const { nodeId, now } = input
        const task = input.taskReport?.result
        if (task) {
            const event = { type: 'result', at: now, status: TASK_RESULTS[task.status] } as const
            await this.store.apply(client, nodeId, task.id, event, ['processForceQuit'])
        }
        const workload = input.workloadReport?.result
        if (!workload) return
        const event = {
            type: 'result',
            at: now,
            status: WORKLOAD_RESULTS[workload.status],
            ...(workload.logs === undefined ? {} : { logChars: workload.logs.length }),
        } as const
        const outcome = await this.store.apply(client, nodeId, workload.id, event, ['workloadAction', 'workloadLogs'])
        const finished = outcome.outcome === 'applied' && outcome.record.kind === 'workloadLogs'
        if (finished && workload.status === 'done' && workload.logs !== undefined) {
            output.logExcerpt = { id: workload.id, logs: workload.logs }
        }
    }

    private async deliver(client: PoolClient, input: ExchangeInput, output: ExchangeOutput): Promise<void> {
        const { nodeId, now } = input
        const queued = await this.store.queuedForNode(
            client,
            nodeId,
            now,
            HTTP_COMMAND_KINDS,
            MAX_ACTIVE_COMMANDS_PER_NODE,
        )
        for (const command of queued.filter(isHttpCommand)) {
            if (this.leftToWebSocket(command, input) || slotTaken(command, output)) continue
            const denial = deliveryDenial(input.capability, command)
            if (denial) {
                await this.store.apply(client, nodeId, command.id, { type: 'cancel', at: now, code: denial })
                continue
            }
            const plan = planFor(command, input)
            if (plan === 'reject') {
                const event = { type: 'reject', at: now, code: FailureCode.targetUnavailable } as const
                await this.store.apply(client, nodeId, command.id, event)
            } else if (plan === 'deliver') {
                const timeoutMs = executionTimeoutMs(command)
                const event = { type: 'deliver', at: now, channel: 'http', timeoutMs } as const
                const outcome = await this.store.apply(client, nodeId, command.id, event)
                if (outcome.outcome === 'applied') Object.assign(output, offered(command))
            }
        }
    }

    private leftToWebSocket(command: CommandRecord, input: ExchangeInput): boolean {
        return input.connected && input.now.getTime() - command.createdAt.getTime() < HTTP_FALLBACK_AFTER_MS
    }
}
