import { Injectable } from '@nestjs/common'
import { AuthEventsSectionSchema, sectionIsCurrent, type AuthEventsSection } from '@fullstack-starter/shared'
import {
    SectionSink,
    type SampleSectionContext,
    type SampleSectionSink,
    type SectionWithdrawal,
} from '../sections/section-sink.js'
import { AuditStore } from './audit-store.js'

/**
 * Stores the aggregated authentication events of the `authEvents` section. Counters are only stored from a fresh
 * section. The state of the sources is stored from every delivery, so a journal that the agent may not read is shown as
 * denied instead of as an empty list. When the policy of the node switches the audit events off, everything stored for
 * the node is deleted.
 */
@Injectable()
@SectionSink()
export class AuthEventsSink implements SampleSectionSink<AuthEventsSection> {
    readonly section = 'authEvents'
    readonly schema = AuthEventsSectionSchema

    constructor(private readonly store: AuditStore) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<AuthEventsSection>): Promise<void> {
        await this.store.record(client, node.id, payload, sectionIsCurrent(meta), receivedAt)
    }

    async withdraw({ client, nodeId }: SectionWithdrawal): Promise<void> {
        await this.store.withdraw(client, nodeId)
    }
}
