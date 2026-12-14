import { Injectable } from '@nestjs/common'
import { AuthEventsSectionSchema, sectionIsCurrent, type AuthEventsSectionInput } from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { AuditStore } from './audit-store.js'

/**
 * Stores the aggregated authentication events of the `authEvents` section. Counters are only stored from a fresh
 * section. The state of the sources is stored from every delivery, so a journal that the agent may not read is shown as
 * denied instead of as an empty list.
 */
@Injectable()
@SectionSink()
export class AuthEventsSink implements SampleSectionSink<AuthEventsSectionInput> {
    readonly section = 'authEvents'
    readonly schema = AuthEventsSectionSchema

    constructor(private readonly store: AuditStore) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        meta,
    }: SampleSectionContext<AuthEventsSectionInput>): Promise<void> {
        await this.store.record(client, node.id, payload, sectionIsCurrent(meta), receivedAt)
    }
}
