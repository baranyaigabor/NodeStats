import { Injectable, NotFoundException } from '@nestjs/common'
import type { NodeSection, NodeSections, SectionCapability } from '@fullstack-starter/shared'
import { OptInGate } from './opt-in-gate.js'
import { SampleSectionRegistry } from './section-sink.js'
import { SectionStore } from './section-store.js'
import { toNodeSection, unreportedSection } from './section-view.js'

/**
 * Reads the latest sections of the nodes of an account, with their freshness computed at read time. An opt-in section
 * whose capability the policy of the node switched off is `denied` and carries no payload.
 */
@Injectable()
export class SectionReader {
    constructor(
        private readonly store: SectionStore,
        private readonly registry: SampleSectionRegistry,
        private readonly gate: OptInGate,
    ) {}

    /**
     * Every section the node reported, ordered by name.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @param now The reference time in epoch milliseconds.
     * @returns The sections, empty while the node reported none.
     * @throws NotFoundException when the node does not belong to the account.
     */
    async list(userId: string, nodeId: string, now = Date.now()): Promise<NodeSections> {
        const revoked = await this.revokedOf(userId, nodeId, now)
        const rows = await this.store.list(userId, nodeId)
        return { sections: rows.map((row) => toNodeSection(row, now, revoked)) }
    }

    /**
     * One section of the node. A section the node never reported is `unknown` and has no payload.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @param name The section name.
     * @param now The reference time in epoch milliseconds.
     * @returns The section.
     * @throws NotFoundException when the node does not belong to the account.
     */
    async read(userId: string, nodeId: string, name: string, now = Date.now()): Promise<NodeSection> {
        const revoked = await this.revokedOf(userId, nodeId, now)
        const row = await this.store.find(userId, nodeId, name)
        return row ? toNodeSection(row, now, revoked) : unreportedSection(name, this.registry.validation(name))
    }

    private async revokedOf(userId: string, nodeId: string, now: number): Promise<ReadonlySet<SectionCapability>> {
        const revoked = await this.gate.revokedForUser(userId, nodeId, now)
        if (!revoked) throw new NotFoundException('Node not found')
        return revoked
    }
}
