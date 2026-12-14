import { Injectable } from '@nestjs/common'
import { revokedByStatus, type SectionCapability } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import type { Queryable } from '../control/command-store.js'
import { buildNodeControlState, nodeCapabilityStatus, type NodeControlRow } from '../control/node-control-state.js'
import { NodeControlStore } from '../control/node-control-store.js'

/** The columns of a node row the capability view is derived from. */
export type CapabilityColumns = Pick<
    NodeControlRow,
    'task_state' | 'refresh_interval_ms' | 'last_seen' | 'capabilities' | 'capabilities_seen_at' | 'control_seen_at'
>

/** No capability is revoked. */
export const NO_REVOKED_CAPABILITIES: ReadonlySet<SectionCapability> = new Set()

/**
 * The opt-in capabilities that the current capability view of a node switches off.
 *
 * @param row The capability columns of the node.
 * @param now The reference time in epoch milliseconds.
 * @returns The revoked section capabilities, empty while the view is not current.
 */
export function revokedCapabilitiesOf(row: CapabilityColumns, now: number): ReadonlySet<SectionCapability> {
    return new Set(revokedByStatus(nodeCapabilityStatus(buildNodeControlState(row, now), now)))
}

/**
 * Tells which opt-in capabilities a node has switched off, so what the server shows and stores of an opt-in section
 * follows the policy of the host and not only the last value the agent sent.
 */
@Injectable()
export class OptInGate {
    constructor(
        private readonly nodes: NodeControlStore,
        private readonly database: DatabaseService,
    ) {}

    /**
     * The revoked capabilities of a node.
     *
     * @param nodeId The node.
     * @param now The reference time in epoch milliseconds.
     * @param db The client to read with, the pool by default. The ingest passes its transaction client, so a report
     * of the same sample is already seen.
     * @returns The revoked capabilities, empty for an unknown node.
     */
    async revoked(
        nodeId: string,
        now: number,
        db: Queryable = this.database.pool,
    ): Promise<ReadonlySet<SectionCapability>> {
        const row = await this.nodes.load(db, nodeId)
        return row ? revokedCapabilitiesOf(row, now) : NO_REVOKED_CAPABILITIES
    }

    /**
     * The revoked capabilities of a node of the account.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @param now The reference time in epoch milliseconds.
     * @returns The revoked capabilities, or `undefined` when the node does not belong to the account.
     */
    async revokedForUser(
        userId: string,
        nodeId: string,
        now: number,
    ): Promise<ReadonlySet<SectionCapability> | undefined> {
        const row = await this.nodes.loadForUser(this.database.pool, userId, nodeId)
        return row ? revokedCapabilitiesOf(row, now) : undefined
    }
}
