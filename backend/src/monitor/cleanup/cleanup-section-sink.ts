import { Injectable } from '@nestjs/common'
import {
    CLEANUP_REGRET_WINDOW_MS,
    CleanupInventoryPayloadSchema,
    sectionIsCurrent,
    type CleanupInventoryPayload,
} from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { detectCleanupRegrets, extractRunningObservations } from './cleanup-history.js'
import { inventoryRevision } from './cleanup-inventory.js'
import { CleanupStore } from './cleanup-store.js'

/**
 * Reads the `cleanupInventory` section: the objects the agent offers for cleanup. The newest inventory
 * replaces the stored one, a section that is not current (stale, denied, unsupported) never clears it, so a
 * node whose access was withdrawn is shown with the age of its last inventory instead of an empty one.
 *
 * Also records compact last-seen-running observations and detects regrets when removed objects reappear
 * within 48 hours (excluding same-compose-project recreates within 5 minutes).
 */
@Injectable()
@SectionSink()
export class CleanupInventorySink implements SampleSectionSink<CleanupInventoryPayload> {
    readonly section = 'cleanupInventory'
    readonly schema = CleanupInventoryPayloadSchema

    constructor(private readonly store: CleanupStore) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        meta,
    }: SampleSectionContext<CleanupInventoryPayload>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        const collectedAt = meta.collectedAt ? new Date(meta.collectedAt) : null
        const observedAt = collectedAt ?? receivedAt
        const [previous, workloadInventory, removals] = await Promise.all([
            this.store.inventory(client, node.id),
            this.store.workloadInventory(client, node.id),
            this.store.recentRemovals(client, node.id, new Date(observedAt.getTime() - CLEANUP_REGRET_WINDOW_MS)),
        ])
        await this.store.saveInventory(client, node.id, {
            revision: inventoryRevision(payload.resources),
            collectedAt,
            receivedAt,
            complete: payload.complete && !meta.partial,
            engines: payload.engines,
            systemLog: payload.systemLog,
            summary: payload.summary,
            resources: payload.resources,
            projects: payload.projects,
            repositories: payload.repositories,
        })
        const observations = extractRunningObservations(
            { resources: payload.resources, projects: payload.projects, repositories: payload.repositories },
            workloadInventory,
            observedAt,
        )
        await this.store.recordObservations(client, node.id, observations)
        const regrets = detectCleanupRegrets(removals, payload.resources, observedAt, previous?.resources ?? [])
        await this.store.recordRegrets(client, node.id, regrets)
    }
}
