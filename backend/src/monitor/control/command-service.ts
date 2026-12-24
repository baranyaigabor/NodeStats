import { randomUUID } from 'node:crypto'
import { ConflictException, Injectable, Optional } from '@nestjs/common'
import type { PoolClient } from 'pg'
import {
    MONITOR_TASK_LIST_MAX_AGE_MS,
    MonitorTaskListSchema,
    PROCESS_ACTION_FEATURE,
    PROCESS_DETAILS_FEATURE,
    STARTUP_ITEM_ACTION_FEATURE,
    type ControlCommandRequest,
    type ControlCommandStatus,
    type ControlCommandSubmit,
    type MonitorSample,
    type MonitorTaskList,
    type MonitorTaskTarget,
    type NodeCapabilityStatus,
    type NodeControlStatus,
    type ProcessActionArgs,
    type ProcessDetailsJob,
    type StartupItemActionArgs,
    type StartupItemActionResult,
    type WorkloadActionInput,
    type WorkloadActions,
} from '@fullstack-starter/shared'
import { WorkloadLogCache } from '../workload-log-cache.js'
import { CommandDispatcher } from './command-dispatcher.js'
import { admitCommand } from './command-gate.js'
import { settleAt } from './command-lifecycle.js'
import { CommandStore } from './command-store.js'
import { COMMAND_FAMILY_KINDS, commandFamily, type CommandRecord } from './command-types.js'
import { ConnectionRegistry } from './connection-registry.js'
import { MAX_ACTIVE_COMMANDS_PER_NODE, SWEEP_BATCH, commandTtlMs } from './control.constants.js'
import { dedicatedKindRefusal, inProgressRefusal, missingRefusal, queueFullRefusal } from './capability-errors.js'
import { HttpExchange, type ExchangeOutput } from './http-exchange.js'
import { legacyTaskJob, legacyWorkloadJob, logExcerptVisible } from './legacy-projection.js'
import { buildNodeControlState, nodeCapabilityStatus, type NodeControlRow } from './node-control-state.js'
import { NodeControlStore } from './node-control-store.js'

const IN_PROGRESS_MESSAGES = {
    process: 'Another process action is already in progress',
    processRead: 'Another process details request is already in progress',
    workload: 'Another workload action is in progress on this host',
    benchmark: 'A benchmark is already queued or running on this host',
    cleanup: 'A cleanup job is already queued or running on this host',
    update: 'An update is already in progress on this host',
    startup: 'Another startup item action is already in progress on this host',
} as const

/** The slice of a node row the ingest hands over together with a sample. */
export type SampleNode = Pick<
    NodeControlRow,
    | 'id'
    | 'user_id'
    | 'task_state'
    | 'refresh_interval_ms'
    | 'last_seen'
    | 'capabilities'
    | 'capabilities_seen_at'
    | 'control_seen_at'
>

/** Everything the ingest hands over for one accepted sample. */
export type SampleHandoff = {
    node: SampleNode
    sample: MonitorSample
    taskReport: MonitorSample['tasks']
    workloadReport: MonitorSample['workloadControl']
    now: Date
}

function supportedRequest(input: ControlCommandSubmit): ControlCommandRequest {
    switch (input.kind) {
        case 'processForceQuit':
            return { kind: input.kind, args: input.args }
        case 'processAction':
            return { kind: input.kind, args: input.args }
        case 'processDetails':
            return { kind: input.kind, args: input.args }
        case 'workloadAction':
            return { kind: input.kind, args: input.args }
        case 'workloadLogs':
            return { kind: input.kind, args: input.args }
        case 'selfUpdate':
            return { kind: input.kind, args: input.args }
        case 'startupItemAction':
            return { kind: input.kind, args: input.args }
        case 'runBenchmark':
        case 'cancelBenchmark':
        case 'cleanup':
            throw dedicatedKindRefusal(input.kind)
        default: {
            const unreachable: never = input
            return unreachable
        }
    }
}

function toStatus(record: CommandRecord, now: Date): ControlCommandStatus {
    const command = settleAt(record, now)
    return {
        id: command.id,
        nodeId: command.nodeId,
        kind: command.kind,
        state: command.state,
        createdAt: command.createdAt.toISOString(),
        expiresAt: command.expiresAt.toISOString(),
        ...(command.finishedAt ? { finishedAt: command.finishedAt.toISOString() } : {}),
        ...(command.failureCode ? { failureCode: command.failureCode } : {}),
    }
}

/** Account facing command operations: submit, status, the capability view and the legacy job projections. */
@Injectable()
export class CommandService {
    constructor(
        private readonly store: CommandStore,
        private readonly nodes: NodeControlStore,
        private readonly dispatcher: CommandDispatcher,
        private readonly exchange: HttpExchange,
        @Optional() private readonly workloadLogs?: WorkloadLogCache,
        @Optional() private readonly registry?: ConnectionRegistry,
    ) {}

    /**
     * Queues one command for a node of the account. Idempotent per `requestId`: a repeated request returns the
     * stored command, whatever state it reached, instead of queueing a second one.
     */
    async submit(userId: string, nodeId: string, input: ControlCommandSubmit): Promise<ControlCommandStatus> {
        return this.dispatch(userId, nodeId, supportedRequest(input), input.requestId)
    }

    /**
     * Queues a command that is already validated. Domain services such as the benchmark and the cleanup call
     * this for the kinds the generic endpoint does not accept, after they applied their own limits.
     */
    async dispatch(
        userId: string,
        nodeId: string,
        request: ControlCommandRequest,
        requestId?: string,
    ): Promise<ControlCommandStatus> {
        const { record, created } = await this.store.transaction((client) =>
            this.enqueue(client, userId, nodeId, request, requestId),
        )
        if (created) this.dispatcher.kick(nodeId)
        return toStatus(record, new Date())
    }

    /**
     * Cancels the command stored under a request id as long as no agent holds it yet.
     *
     * @returns `true` when the command was cancelled, `false` when it is unknown or already delivered.
     */
    async cancelQueued(userId: string, nodeId: string, requestId: string, code: string): Promise<boolean> {
        return this.store.transaction(async (client) => {
            if (!(await this.nodes.loadForUser(client, userId, nodeId, true))) return false
            const record = await this.store.findByRequestKey(client, nodeId, requestId)
            if (!record) return false
            const event = { type: 'cancel', at: new Date(), code } as const
            return (await this.store.apply(client, nodeId, record.id, event)).outcome === 'applied'
        })
    }

    private async enqueue(
        client: PoolClient,
        userId: string,
        nodeId: string,
        request: ControlCommandRequest,
        requestId?: string,
    ): Promise<{ record: CommandRecord; created: boolean }> {
        const node = await this.nodes.loadForUser(client, userId, nodeId, true)
        const now = new Date()
        const prior = node && requestId ? await this.store.findByRequestKey(client, nodeId, requestId) : undefined
        if (prior) return { record: prior, created: false }
        await this.store.sweepDue(client, now, SWEEP_BATCH, nodeId)
        const taskList =
            node &&
            (request.kind === 'processForceQuit' ||
                request.kind === 'processAction' ||
                request.kind === 'processDetails')
                ? await this.loadFreshTaskList(client, node.id, now)
                : undefined
        const label = admitCommand(node, request, now.getTime(), taskList)
        if (request.kind === 'processAction' && node) {
            const connection = this.registry?.get(node.id)
            if (connection?.ready && !connection.features.has(PROCESS_ACTION_FEATURE)) {
                throw new ConflictException({
                    message:
                        'The agent does not support extended process actions yet. Use Force quit or update the agent.',
                    code: 'PROCESS_ACTION_UNSUPPORTED',
                })
            }
        }
        if (request.kind === 'startupItemAction' && node) {
            const connection = this.registry?.get(node.id)
            if (connection?.ready && !connection.features.has(STARTUP_ITEM_ACTION_FEATURE)) {
                throw new ConflictException({
                    message: 'The agent does not support changing startup items yet. Update the agent to enable it.',
                    code: 'STARTUP_ITEM_ACTION_UNSUPPORTED',
                })
            }
        }
        if (request.kind === 'processDetails' && node) {
            const connection = this.registry?.get(node.id)
            if (connection?.ready && !connection.features.has(PROCESS_DETAILS_FEATURE)) {
                throw new ConflictException({
                    message: 'The agent does not support on-demand process details yet. Update the agent.',
                    code: 'PROCESS_DETAILS_UNSUPPORTED',
                })
            }
        }
        await this.assertRoom(client, nodeId, request)
        return this.store.insert(client, {
            id: randomUUID(),
            userId,
            nodeId,
            label,
            requestKey: requestId ?? null,
            requestedBy: userId,
            createdAt: now,
            expiresAt: new Date(now.getTime() + commandTtlMs(node?.refresh_interval_ms)),
            request,
        })
    }

    private async loadFreshTaskList(client: PoolClient, nodeId: string, now: Date): Promise<MonitorTaskList | null> {
        const { rows } = await client.query<{ collected_at: Date | string; payload: unknown }>(
            'SELECT collected_at, payload FROM monitor_node_task_list WHERE node_id = $1 AND collected_at >= $2',
            [nodeId, new Date(now.getTime() - MONITOR_TASK_LIST_MAX_AGE_MS)],
        )
        const row = rows[0]
        if (!row) return null
        const collectedAtMs = new Date(row.collected_at).getTime()
        if (
            !Number.isFinite(collectedAtMs) ||
            now.getTime() - collectedAtMs > MONITOR_TASK_LIST_MAX_AGE_MS ||
            collectedAtMs > now.getTime() + 60_000
        ) {
            return null
        }
        const parsed = MonitorTaskListSchema.safeParse(row.payload)
        return parsed.success ? parsed.data : null
    }

    private async assertRoom(client: PoolClient, nodeId: string, request: ControlCommandRequest): Promise<void> {
        const family = commandFamily(request.kind)
        if (family && (await this.store.hasActive(client, nodeId, COMMAND_FAMILY_KINDS[family]))) {
            throw inProgressRefusal(IN_PROGRESS_MESSAGES[family])
        }
        if ((await this.store.activeCount(client, nodeId)) >= MAX_ACTIVE_COMMANDS_PER_NODE) throw queueFullRefusal()
    }

    /** Queues a force quit through the Task Manager endpoint. */
    forceQuit(userId: string, nodeId: string, target: MonitorTaskTarget): Promise<ControlCommandStatus> {
        return this.submit(userId, nodeId, { kind: 'processForceQuit', args: target })
    }

    /** Queues a `processAction` command (`quit`, `forceQuit`, `suspend`, `resume`, `setPriority`). */
    processAction(userId: string, nodeId: string, args: ProcessActionArgs): Promise<ControlCommandStatus> {
        return this.submit(userId, nodeId, { kind: 'processAction', args })
    }

    /** Whether a connected agent for `nodeId` advertised `processAction.v1`. */
    supportsProcessAction(nodeId: string): boolean {
        const connection = this.registry?.get(nodeId)
        return Boolean(connection?.ready && connection.features.has(PROCESS_ACTION_FEATURE))
    }

    /** Queues a `startupItemAction` command (`enable`, `disable`, `start`, `stop`, `restart`). */
    startupItemAction(userId: string, nodeId: string, args: StartupItemActionArgs): Promise<ControlCommandStatus> {
        return this.submit(userId, nodeId, { kind: 'startupItemAction', args })
    }

    /** Whether a connected agent for `nodeId` advertised `startupItemAction.v1`. */
    supportsStartupItemAction(nodeId: string): boolean {
        const connection = this.registry?.get(nodeId)
        return Boolean(connection?.ready && connection.features.has(STARTUP_ITEM_ACTION_FEATURE))
    }

    /** Capability, feature support, and latest action result for a node's startup item controls. */
    async startupItemsControl(
        userId: string,
        nodeId: string,
    ): Promise<{
        supported: boolean
        connected: boolean
        capabilities?: NodeCapabilityStatus
        latest?: {
            id: string
            state: ControlCommandStatus['state']
            failureCode?: string
            result?: StartupItemActionResult
        }
    }> {
        const row = await this.nodes.loadForUser(this.store.reader, userId, nodeId)
        if (!row) throw missingRefusal('Node not found')
        const now = Date.now()
        const capabilities = this.capabilityView(row, now)
        const latest = await this.store.latestOfKinds(this.store.reader, nodeId, COMMAND_FAMILY_KINDS.startup)
        const settled = latest ? settleAt(latest, new Date(now)) : undefined
        return {
            supported: this.supportsStartupItemAction(nodeId),
            connected: capabilities?.connected ?? false,
            ...(capabilities ? { capabilities } : {}),
            ...(settled
                ? {
                      latest: {
                          id: settled.id,
                          state: settled.state,
                          ...(settled.failureCode ? { failureCode: settled.failureCode } : {}),
                          ...(settled.result?.startupItemAction ? { result: settled.result.startupItemAction } : {}),
                      },
                  }
                : {}),
        }
    }

    /** Status and observed result of one `startupItemAction` command. */
    async startupItemActionStatus(
        userId: string,
        nodeId: string,
        commandId: string,
    ): Promise<ControlCommandStatus & { result?: StartupItemActionResult }> {
        const record = await this.store.findForUser(this.store.reader, userId, nodeId, commandId)
        if (!record || record.kind !== 'startupItemAction') throw missingRefusal('Command not found')
        const settled = settleAt(record, new Date())
        return {
            ...toStatus(record, new Date()),
            ...(settled.result?.startupItemAction ? { result: settled.result.startupItemAction } : {}),
        }
    }

    /** Queues an on-demand `processDetails` command in its own `processRead` command family. */
    async processDetails(userId: string, nodeId: string, target: MonitorTaskTarget): Promise<ProcessDetailsJob> {
        const status = await this.submit(userId, nodeId, { kind: 'processDetails', args: target })
        return { id: status.id, nodeId: status.nodeId, state: status.state }
    }

    /** Reads the status and optional parsed details payload of a `processDetails` command. */
    async processDetailsStatus(userId: string, nodeId: string, commandId: string): Promise<ProcessDetailsJob> {
        const record = await this.store.findForUser(this.store.reader, userId, nodeId, commandId)
        if (!record || record.kind !== 'processDetails') throw missingRefusal('Process details request not found')
        const command = settleAt(record, new Date())
        return {
            id: command.id,
            nodeId: command.nodeId,
            state: command.state,
            ...(command.result?.processDetails ? { details: command.result.processDetails } : {}),
            ...(command.failureCode ? { failureCode: command.failureCode } : {}),
        }
    }

    /** Whether a connected agent for `nodeId` advertised `processDetails.v1`. */
    supportsProcessDetails(nodeId: string): boolean {
        const connection = this.registry?.get(nodeId)
        return Boolean(connection?.ready && connection.features.has(PROCESS_DETAILS_FEATURE))
    }
    /** Queues a workload action or log read through the workload endpoint. */
    requestWorkload(userId: string, nodeId: string, input: WorkloadActionInput): Promise<ControlCommandStatus> {
        const { target, operation } = input
        return this.submit(
            userId,
            nodeId,
            operation === 'logs'
                ? { kind: 'workloadLogs', args: { target } }
                : { kind: 'workloadAction', args: { target, operation } },
        )
    }

    /** Public status of one command of the account's node. */
    async status(userId: string, nodeId: string, commandId: string): Promise<ControlCommandStatus> {
        const record = await this.store.findForUser(this.store.reader, userId, nodeId, commandId)
        if (!record) throw missingRefusal('Command not found')
        return toStatus(record, new Date())
    }

    /** Connection and capability view of one node of the account. */
    async nodeStatus(userId: string, nodeId: string): Promise<NodeControlStatus> {
        const row = await this.nodes.loadForUser(this.store.reader, userId, nodeId)
        if (!row) throw missingRefusal('Node not found')
        const now = Date.now()
        const capabilities = nodeCapabilityStatus(buildNodeControlState(row, now), now)
        return { connected: capabilities.connected, capabilities }
    }

    /** The capability view for the Task Manager and workload endpoints. Absent while nothing is known about the node. */
    capabilityView(
        row: Pick<
            NodeControlRow,
            | 'task_state'
            | 'refresh_interval_ms'
            | 'last_seen'
            | 'capabilities'
            | 'capabilities_seen_at'
            | 'control_seen_at'
        >,
        now: number,
    ): NodeCapabilityStatus | undefined {
        const status = nodeCapabilityStatus(buildNodeControlState(row, now), now)
        return status.state === 'unknown' ? undefined : status
    }

    /** The force quit job shown by the Task Manager endpoint. */
    async taskJob(nodeId: string, now: number) {
        const latest = await this.store.latestOfKinds(this.store.reader, nodeId, COMMAND_FAMILY_KINDS.process)
        return legacyTaskJob(latest, now)
    }

    /** The workload job shown by the workload endpoint, with its log excerpt while that is still available. */
    async workloadJob(nodeId: string, target: string, now: number): Promise<WorkloadActions['job']> {
        const latest = await this.store.latestOfKinds(this.store.reader, nodeId, COMMAND_FAMILY_KINDS.workload)
        const job = legacyWorkloadJob(latest, target, now)
        if (!job || !latest) return null
        const visible = logExcerptVisible(settleAt(latest, new Date(now)), now)
        const logs = visible ? await this.workloadLogs?.get(job.id).catch(() => undefined) : undefined
        return { ...job, logs }
    }

    /**
     * Handles one accepted HTTP sample: takes the results the agent reports and hands queued commands back in
     * the ingest response. Skips all command work for idle nodes. The capability report of the sample is stored
     * by its section sink before, so the node row is read again when the sample carried one.
     */
    async handleSample(client: PoolClient, handoff: SampleHandoff): Promise<ExchangeOutput> {
        const { node, sample, now } = handoff
        const idle = !handoff.taskReport?.result && !handoff.workloadReport?.result
        if (
            idle &&
            !(await this.store.hasActive(client, node.id, [
                ...COMMAND_FAMILY_KINDS.process,
                ...COMMAND_FAMILY_KINDS.workload,
            ]))
        ) {
            return {}
        }
        const stored = sample.capabilities ? ((await this.nodes.load(client, node.id)) ?? node) : node
        const state = buildNodeControlState(stored, now.getTime())
        const output = await this.exchange.run(client, {
            nodeId: node.id,
            now,
            taskReport: handoff.taskReport,
            workloadReport: handoff.workloadReport,
            metrics: sample.metrics,
            capability: nodeCapabilityStatus(state, now.getTime()),
            connected: state.connected,
        })
        if (output.logExcerpt) {
            await this.workloadLogs?.put(output.logExcerpt.id, output.logExcerpt.logs).catch(() => undefined)
        }
        return output
    }
}
