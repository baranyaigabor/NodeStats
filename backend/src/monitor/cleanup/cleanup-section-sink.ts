import { Injectable } from '@nestjs/common'
import {
    CleanupInventorySectionSchema,
    sectionIsCurrent,
    type CleanupInventorySection,
} from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { inventoryRevision } from './cleanup-inventory.js'
import { CleanupStore } from './cleanup-store.js'

/**
 * Reads the `cleanupInventory` section: the objects the agent offers for cleanup. The newest inventory
 * replaces the stored one, a section that is not current (stale, denied, unsupported) never clears it, so a
 * node whose access was withdrawn is shown with the age of its last inventory instead of an empty one.
 */
@Injectable()
@SectionSink()
export class CleanupInventorySink implements SampleSectionSink<CleanupInventorySection> {
    readonly section = 'cleanupInventory'
    readonly schema = CleanupInventorySectionSchema

    constructor(private readonly store: CleanupStore) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        meta,
    }: SampleSectionContext<CleanupInventorySection>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.store.saveInventory(client, node.id, {
            revision: inventoryRevision(payload.resources),
            collectedAt: meta.collectedAt ? new Date(meta.collectedAt) : null,
            receivedAt,
            complete: payload.complete && !meta.partial,
            engines: payload.engines,
            systemLog: payload.systemLog,
            summary: payload.summary,
            resources: payload.resources,
        })
    }
}
