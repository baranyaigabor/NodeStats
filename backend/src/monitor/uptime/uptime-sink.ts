import { Injectable } from '@nestjs/common'
import {
    UptimeCheckResultSchema,
    UptimeChecksSectionSchema,
    sectionIsCurrent,
    type UptimeChecksSectionInput,
} from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { normalizeResult, type NormalizedResult } from './uptime-result.js'
import { UptimeStore } from './uptime-store.js'

/**
 * Stores the results of the `uptimeChecks` section. Results are only stored from a fresh section, and a missing check
 * is never read as a removal: an unreachable agent or a denied section leaves the stored state to age into `stale`.
 */
@Injectable()
@SectionSink()
export class UptimeChecksSink implements SampleSectionSink<UptimeChecksSectionInput> {
    readonly section = 'uptimeChecks'
    readonly schema = UptimeChecksSectionSchema

    constructor(private readonly store: UptimeStore) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        meta,
    }: SampleSectionContext<UptimeChecksSectionInput>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.store.record(client, node.id, readResults(payload, receivedAt), receivedAt)
    }
}

function readResults(section: UptimeChecksSectionInput, receivedAt: Date): NormalizedResult[] {
    const results: NormalizedResult[] = []
    for (const entry of section.checks ?? []) {
        const parsed = UptimeCheckResultSchema.safeParse(entry)
        const result = parsed.success ? normalizeResult(parsed.data, receivedAt, section) : null
        if (result !== null) results.push(result)
    }
    return results
}
