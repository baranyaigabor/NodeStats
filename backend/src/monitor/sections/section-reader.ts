import { Injectable, NotFoundException } from '@nestjs/common'
import type { NodeSection, NodeSections } from '@fullstack-starter/shared'
import { SampleSectionRegistry } from './section-sink.js'
import { SectionStore } from './section-store.js'
import { toNodeSection, unreportedSection } from './section-view.js'

/** Reads the latest sections of the nodes of an account, with their freshness computed at read time. */
@Injectable()
export class SectionReader {
    constructor(
        private readonly store: SectionStore,
        private readonly registry: SampleSectionRegistry,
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
        await this.assertOwned(userId, nodeId)
        const rows = await this.store.list(userId, nodeId)
        return { sections: rows.map((row) => toNodeSection(row, now)) }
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
        await this.assertOwned(userId, nodeId)
        const row = await this.store.find(userId, nodeId, name)
        return row ? toNodeSection(row, now) : unreportedSection(name, this.registry.validation(name))
    }

    private async assertOwned(userId: string, nodeId: string): Promise<void> {
        if (!(await this.store.owns(userId, nodeId))) throw new NotFoundException('Node not found')
    }
}
