import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import {
    CONTROL_MAX_INFLIGHT_COMMANDS,
    PROCESS_ACTION_FEATURE,
    PROCESS_DETAILS_FEATURE,
    STARTUP_ITEM_ACTION_FEATURE,
} from '@fullstack-starter/shared'
import type { AgentConnection } from './agent-connection.js'
import { CommandStore } from './command-store.js'
import type { CommandRecord } from './command-types.js'
import { commandMessage } from './control-codec.js'
import {
    COMMAND_PURGE_BATCH,
    COMMAND_RETENTION_MS,
    DISPATCH_SWEEP_INTERVAL_MS,
    MAX_ACTIVE_COMMANDS_PER_NODE,
    PURGE_INTERVAL_MS,
    SWEEP_BATCH,
    executionTimeoutMs,
} from './control.constants.js'
import { ConnectionRegistry } from './connection-registry.js'
import { deliveryDenial } from './delivery-policy.js'
import { buildNodeControlState, nodeCapabilityStatus } from './node-control-state.js'
import { NodeControlStore } from './node-control-store.js'

/**
 * Moves queued commands to connected agents and keeps the command table honest: it expires commands nobody
 * picked up in time, times out commands the agent never answered, and purges old finished commands.
 * The database is the source of truth, so any instance may submit a command and the instance that holds
 * the agent connection delivers it within one sweep.
 */
@Injectable()
export class CommandDispatcher implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(CommandDispatcher.name)
    private readonly delivering = new Map<string, { again: boolean }>()
    private sweepTimer?: NodeJS.Timeout
    private purgeTimer?: NodeJS.Timeout
    private sweeping = false

    constructor(
        private readonly store: CommandStore,
        private readonly nodes: NodeControlStore,
        private readonly registry: ConnectionRegistry,
    ) {}

    onModuleInit(): void {
        this.sweepTimer = setInterval(() => void this.sweep(), DISPATCH_SWEEP_INTERVAL_MS).unref()
        this.purgeTimer = setInterval(() => void this.purge(), PURGE_INTERVAL_MS).unref()
    }

    onModuleDestroy(): void {
        clearInterval(this.sweepTimer)
        clearInterval(this.purgeTimer)
    }

    /** Delivers queued commands to the node if this process holds its connection. Never throws. */
    kick(nodeId: string): void {
        const connection = this.registry.get(nodeId)
        if (connection?.ready) void this.deliver(connection)
    }

    /** Delivers everything that is deliverable. Concurrent calls for one connection collapse into one more pass. */
    async deliver(connection: AgentConnection): Promise<void> {
        const running = this.delivering.get(connection.id)
        if (running) {
            running.again = true
            return
        }
        const entry = { again: false }
        this.delivering.set(connection.id, entry)
        try {
            do {
                entry.again = false
                await this.deliverWhilePossible(connection)
            } while (entry.again)
        } catch (error) {
            this.logger.warn(`Delivery failed for node ${connection.identity.nodeId}: ${describe(error)}`)
        } finally {
            this.delivering.delete(connection.id)
        }
    }

    private async deliverWhilePossible(connection: AgentConnection): Promise<void> {
        let delivered: number
        do {
            delivered = await this.deliverBatch(connection)
        } while (delivered > 0 && connection.isOpen)
    }

    private async deliverBatch(connection: AgentConnection): Promise<number> {
        const { nodeId } = connection.identity
        const outgoing = await this.store.transaction(async (client) => {
            const node = await this.nodes.load(client, nodeId, true)
            if (!node) return []
            const now = new Date()
            await this.store.sweepDue(client, now, SWEEP_BATCH, nodeId)
            const capacity = CONTROL_MAX_INFLIGHT_COMMANDS - (await this.store.inFlightCount(client, nodeId, 'ws'))
            const status = nodeCapabilityStatus(buildNodeControlState(node, now.getTime()), now.getTime())
            const queued = await this.store.queuedForNode(client, nodeId, now, undefined, MAX_ACTIVE_COMMANDS_PER_NODE)
            const delivered: CommandRecord[] = []
            for (const command of queued) {
                const denial = deliveryDenial(status, command)
                if (denial) {
                    await this.store.apply(client, nodeId, command.id, { type: 'cancel', at: now, code: denial })
                } else if (command.kind === 'processAction' && !connection.features.has(PROCESS_ACTION_FEATURE)) {
                    await this.store.apply(client, nodeId, command.id, {
                        type: 'cancel',
                        at: now,
                        code: 'notSupported',
                    })
                } else if (
                    command.kind === 'startupItemAction' &&
                    !connection.features.has(STARTUP_ITEM_ACTION_FEATURE)
                ) {
                    await this.store.apply(client, nodeId, command.id, {
                        type: 'cancel',
                        at: now,
                        code: 'notSupported',
                    })
                } else if (command.kind === 'processDetails' && !connection.features.has(PROCESS_DETAILS_FEATURE)) {
                    await this.store.apply(client, nodeId, command.id, {
                        type: 'cancel',
                        at: now,
                        code: 'notSupported',
                    })
                } else if (delivered.length < capacity && connection.isOpen) {
                    const event = {
                        type: 'deliver',
                        at: now,
                        channel: 'ws',
                        timeoutMs: executionTimeoutMs(command),
                    } as const
                    const outcome = await this.store.apply(client, nodeId, command.id, event)
                    if (outcome.outcome === 'applied') delivered.push(outcome.record)
                }
            }
            return delivered
        })
        for (const [index, record] of outgoing.entries()) {
            if (!connection.send(commandMessage(record))) {
                await this.release(nodeId, outgoing.slice(index))
                break
            }
        }
        return outgoing.length
    }

    private async release(nodeId: string, records: readonly CommandRecord[]): Promise<void> {
        await this.store.transaction(async (client) => {
            const at = new Date()
            for (const { id } of records) await this.store.apply(client, nodeId, id, { type: 'requeue', at })
        })
    }

    /** Returns commands that were delivered over a connection but never acknowledged to the queue. */
    async releaseUnacknowledged(nodeId: string): Promise<void> {
        const changed = await this.store.transaction(async (client) => {
            await this.nodes.load(client, nodeId, true)
            const at = new Date()
            const held = await this.store.inFlightForNode(client, nodeId)
            const unacknowledged = held.filter((record) => record.state === 'sent' && record.channel === 'ws')
            for (const { id } of unacknowledged) await this.store.apply(client, nodeId, id, { type: 'requeue', at })
            return unacknowledged.length
        })
        if (changed > 0) this.kick(nodeId)
    }

    /** One pass of expiry, timeout and delivery for commands that were queued on any instance. */
    async sweep(): Promise<void> {
        if (this.sweeping) return
        this.sweeping = true
        try {
            const now = new Date()
            const changed = await this.store.transaction((client) => this.store.sweepDue(client, now, SWEEP_BATCH))
            const waiting = await this.store.queuedNodeIds(this.store.reader, this.registry.nodeIds(), now)
            for (const nodeId of new Set([...waiting, ...changed.map(({ nodeId }) => nodeId)])) this.kick(nodeId)
        } catch (error) {
            this.logger.warn(`Command sweep failed: ${describe(error)}`)
        } finally {
            this.sweeping = false
        }
    }

    private async purge(): Promise<void> {
        try {
            const before = new Date(Date.now() - COMMAND_RETENTION_MS)
            let removed: number
            do {
                removed = await this.store.transaction((client) =>
                    this.store.purge(client, before, COMMAND_PURGE_BATCH),
                )
            } while (removed === COMMAND_PURGE_BATCH)
        } catch (error) {
            this.logger.warn(`Command purge failed: ${describe(error)}`)
        }
    }
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error'
}
