import { Injectable } from '@nestjs/common'
import {
    InventorySectionSchema,
    WorkloadInventorySectionSchema,
    sectionIsCurrent,
    type InventorySectionInput,
    type WorkloadInventorySection,
} from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { inventorySnapshot, workloadSnapshot } from './drift-facts.js'
import { DriftRecorder } from './drift-recorder.js'

/** Feeds the host inventory of the `inventory` section into the drift log. A section that is not current is ignored. */
@Injectable()
@SectionSink()
export class InventorySink implements SampleSectionSink<InventorySectionInput> {
    readonly section = 'inventory'
    readonly schema = InventorySectionSchema

    constructor(private readonly recorder: DriftRecorder) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        meta,
    }: SampleSectionContext<InventorySectionInput>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.recorder.record(client, node.id, 'host', inventorySnapshot(payload), receivedAt)
    }
}

/** Feeds the image tags and digests of the `workloadInventory` section into the drift log. */
@Injectable()
@SectionSink()
export class WorkloadInventorySink implements SampleSectionSink<WorkloadInventorySection> {
    readonly section = 'workloadInventory'
    readonly schema = WorkloadInventorySectionSchema

    constructor(private readonly recorder: DriftRecorder) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        meta,
    }: SampleSectionContext<WorkloadInventorySection>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.recorder.record(client, node.id, 'workloads', workloadSnapshot(payload), receivedAt)
    }
}
