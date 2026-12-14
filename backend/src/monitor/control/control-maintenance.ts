import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import {
    CONTROL_HEARTBEAT_INTERVAL_MS,
    CONTROL_HEARTBEAT_TIMEOUT_FACTOR,
    ControlCloseCode,
} from '@fullstack-starter/shared'
import { ConnectionRegistry } from './connection-registry.js'
import { MAINTENANCE_INTERVAL_MS } from './control.constants.js'
import { NodeControlStore } from './node-control-store.js'

const HEARTBEAT_TIMEOUT_MS = CONTROL_HEARTBEAT_INTERVAL_MS * CONTROL_HEARTBEAT_TIMEOUT_FACTOR

/**
 * Periodic upkeep of the live connections: closes silent ones, closes the ones whose credential was revoked
 * or rotated, and refreshes the presence stamp that tells every instance which nodes are connected.
 */
@Injectable()
export class ControlMaintenance implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(ControlMaintenance.name)
    private timer?: NodeJS.Timeout
    private running = false

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly nodes: NodeControlStore,
    ) {}

    onModuleInit(): void {
        this.timer = setInterval(() => void this.run(), MAINTENANCE_INTERVAL_MS).unref()
    }

    onModuleDestroy(): void {
        clearInterval(this.timer)
    }

    /** One upkeep pass. Never throws. */
    async run(now = new Date()): Promise<void> {
        if (this.running) return
        this.running = true
        try {
            const live = this.registry.all().filter((connection) => {
                const silent = now.getTime() - connection.lastActivityAt > HEARTBEAT_TIMEOUT_MS
                if (silent) connection.close(ControlCloseCode.heartbeatTimeout, 'No sign of life')
                return !silent && connection.isOpen
            })
            const hashes = await this.nodes.credentialHashes(live.map(({ identity }) => identity.nodeId))
            const valid = live.filter((connection) => {
                const revoked = hashes.get(connection.identity.nodeId) !== connection.identity.tokenHash
                if (revoked) connection.close(ControlCloseCode.credentialRevoked, 'Credential is no longer valid')
                return !revoked
            })
            await this.nodes.touchPresence(
                valid.map(({ identity }) => identity.nodeId),
                now,
            )
            for (const connection of valid) connection.presenceStamp = now
        } catch (error) {
            this.logger.warn(`Connection upkeep failed: ${error instanceof Error ? error.message : 'unknown error'}`)
        } finally {
            this.running = false
        }
    }
}
