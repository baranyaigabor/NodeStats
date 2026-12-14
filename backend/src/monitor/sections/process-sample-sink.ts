import { Injectable } from '@nestjs/common'
import { ProcessSampleSchema, sectionIsCurrent, type ProcessSample } from '@fullstack-starter/shared'
import { ProcessSampleStore } from './process-sample-store.js'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from './section-sink.js'

/** Keeps the latest bounded process snapshot of the `processSample` section. */
@Injectable()
@SectionSink()
export class ProcessSampleSink implements SampleSectionSink<ProcessSample> {
    readonly section = 'processSample'
    readonly schema = ProcessSampleSchema

    constructor(private readonly store: ProcessSampleStore) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<ProcessSample>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.store.record(client, node.id, payload, receivedAt)
    }
}
