import { Injectable, Optional } from '@nestjs/common'
import {
    MonitorProcessActionResultSchema,
    ProcessDetailsSchema,
    StartupItemActionResultSchema,
    type AgentCapabilities,
    type ControlResultStatus,
    type HelloMessage,
} from '@fullstack-starter/shared'
import { WorkloadLogCache } from '../workload-log-cache.js'
import { CommandOutputRegistry, type CommandOutput } from './command-output.js'
import { CommandDispatcher } from './command-dispatcher.js'
import { isTerminal } from './command-lifecycle.js'
import { LogStreamHub } from './log-stream-hub.js'
import { CommandStore, type ApplyOutcome } from './command-store.js'
import type { CommandRecord } from './command-types.js'
import { NodeControlStore } from './node-control-store.js'

/** A final outcome as reported by the agent. */
export type ReportedResult = {
    commandId: string
    status: ControlResultStatus
    error?: { code: string; message: string }
    logs?: string
    output?: CommandOutput
}

/** What a reconnecting agent says it still holds. */
export type ResumeReport = NonNullable<HelloMessage['resume']>

/** How a reconnect changed the commands of a node. */
export type Reconciliation = { requeued: number; abandoned: number }

/** Applies what a connected agent reports about its commands, exactly once per command. */
@Injectable()
export class AgentReports {
    constructor(
        private readonly store: CommandStore,
        private readonly nodes: NodeControlStore,
        private readonly dispatcher: CommandDispatcher,
        @Optional() private readonly workloadLogs?: WorkloadLogCache,
        @Optional() private readonly logStreams?: LogStreamHub,
        @Optional() private readonly outputs?: CommandOutputRegistry,
    ) {}

    /** Stores a capability report and lets the dispatcher re-check the queue against it. */
    async recordCapabilities(nodeId: string, capabilities: AgentCapabilities): Promise<void> {
        await this.nodes.recordCapabilities(this.store.reader, nodeId, capabilities, new Date())
        this.dispatcher.kick(nodeId)
        this.logStreams?.capabilitiesChanged(nodeId)
    }

    /** True when the agent's policy revision differs from the stored report, so a fresh report is needed. */
    async needsResync(nodeId: string, policyRevision: string): Promise<boolean> {
        return (await this.nodes.storedPolicyRevision(nodeId)) !== policyRevision
    }

    /** Records that the agent accepted or started a command. */
    async acknowledge(nodeId: string, commandId: string, status: 'accepted' | 'running'): Promise<ApplyOutcome> {
        return this.store.transaction((client) =>
            this.store.apply(client, nodeId, commandId, { type: 'ack', at: new Date(), status }),
        )
    }

    /** Records the final outcome. A repeated result changes nothing and reports the stored state again. */
    async finish(nodeId: string, result: ReportedResult): Promise<ApplyOutcome> {
        const parsedAction =
            result.output?.processAction !== undefined
                ? MonitorProcessActionResultSchema.safeParse(result.output.processAction)
                : undefined
        const parsedStartup =
            result.output?.startupItemAction !== undefined
                ? StartupItemActionResultSchema.safeParse(result.output.startupItemAction)
                : undefined
        const parsedDetails =
            result.output?.processDetails !== undefined
                ? ProcessDetailsSchema.safeParse(result.output.processDetails)
                : undefined
        const event = {
            type: 'result',
            at: new Date(),
            status: result.status,
            ...(result.error ? { error: result.error } : {}),
            ...(result.logs === undefined ? {} : { logChars: result.logs.length }),
            ...(parsedAction?.success ? { processAction: parsedAction.data } : {}),
            ...(parsedStartup?.success ? { startupItemAction: parsedStartup.data } : {}),
            ...(parsedDetails?.success ? { processDetails: parsedDetails.data } : {}),
        } as const
        const outcome = await this.store.transaction(async (client) => {
            const applied = await this.store.apply(client, nodeId, result.commandId, event)
            if (applied.outcome === 'applied') {
                await this.outputs?.deliver(client, {
                    record: applied.record,
                    output: result.output,
                    logs: result.logs,
                })
            }
            return applied
        })
        if (outcome.outcome === 'applied') {
            await this.keepLogs(outcome.record, result.logs)
            this.dispatcher.kick(nodeId)
        }
        return outcome
    }

    private async keepLogs(record: CommandRecord, logs: string | undefined): Promise<void> {
        if (record.kind !== 'workloadLogs' || record.state !== 'succeeded' || logs === undefined) return
        await this.workloadLogs?.put(record.id, logs).catch(() => undefined)
    }

    /**
     * Aligns the stored commands with what the agent still holds after a reconnect. Commands that were
     * delivered but never reached the agent go back to the queue, commands the agent no longer knows about
     * and has no result for are failed. Results the agent still has to deliver are kept.
     */
    async reconcile(nodeId: string, resume: ResumeReport | undefined): Promise<Reconciliation> {
        const known = new Set([...(resume?.inflight ?? []), ...(resume?.unconfirmed ?? [])])
        return this.store.transaction(async (client) => {
            await this.nodes.load(client, nodeId, true)
            const at = new Date()
            const lost = (await this.store.inFlightForNode(client, nodeId)).filter(
                (record) => record.channel === 'ws' && !known.has(record.id),
            )
            const counts = { requeued: 0, abandoned: 0 }
            for (const record of lost) {
                const event =
                    record.state === 'sent' ? ({ type: 'requeue', at } as const) : ({ type: 'abandon', at } as const)
                const applied = await this.store.apply(client, nodeId, record.id, event)
                if (applied.outcome !== 'applied') continue
                if (event.type === 'requeue') counts.requeued += 1
                else counts.abandoned += 1
            }
            return counts
        })
    }

    /** The commands among the ids whose result is already stored, so the agent can drop its copy. */
    async storedResults(nodeId: string, ids: readonly string[]): Promise<CommandRecord[]> {
        const records = await this.store.findManyForNode(this.store.reader, nodeId, ids)
        return records.filter((record) => isTerminal(record.state))
    }
}
