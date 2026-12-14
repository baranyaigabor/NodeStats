import { Injectable } from '@nestjs/common'
import { BenchmarkSectionSchema, sectionIsCurrent, type BenchmarkSection } from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { BenchmarkSettlement } from './benchmark-settlement.js'

/**
 * Reads the `benchmark` section: the report of the last finished run of the agent. It settles a run whose
 * result frame was lost, for example because the agent restarted right after the run, and it corrects a run
 * that was given up for lack of news. Reports of runs the server does not know are ignored.
 */
@Injectable()
@SectionSink()
export class BenchmarkSectionSink implements SampleSectionSink<BenchmarkSection> {
    readonly section = 'benchmark'
    readonly schema = BenchmarkSectionSchema

    constructor(private readonly settlement: BenchmarkSettlement) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<BenchmarkSection>): Promise<void> {
        if (!sectionIsCurrent(meta) || !payload.lastResult) return
        await this.settlement.acceptReport(client, node.id, payload.lastResult, receivedAt)
    }
}
