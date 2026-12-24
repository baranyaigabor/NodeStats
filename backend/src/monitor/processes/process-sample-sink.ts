import { Injectable } from '@nestjs/common'
import { ProcessSampleSchema, sectionIsCurrent, type ProcessSample } from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { ProcessHistoryStore } from './process-history.store.js'

/** Aggregates fresh `processSample` sections into `monitor_process_minute` UTC minute buckets. */
@Injectable()
@SectionSink()
export class ProcessSampleSink implements SampleSectionSink<ProcessSample> {
    readonly section = 'processSample'
    readonly schema = ProcessSampleSchema

    constructor(private readonly store: ProcessHistoryStore) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<ProcessSample>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        const collectedAt = meta.collectedAt ? new Date(meta.collectedAt) : receivedAt
        const at = Number.isFinite(collectedAt.getTime()) ? collectedAt : receivedAt
        await this.store.mergeSample(client, node.id, at, payload.processes)
    }
}
