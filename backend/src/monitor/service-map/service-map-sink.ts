import { Injectable } from '@nestjs/common'
import { ServiceMapSectionSchema, type ServiceMapSection } from '@fullstack-starter/shared'
import {
    SectionSink,
    type SampleSectionContext,
    type SampleSectionSink,
    type SectionWithdrawal,
} from '../sections/section-sink.js'
import { ServiceMapStore } from './service-map-store.js'

/**
 * Stores the service map of the `serviceMap` section. A delivery that is not current, or that carries no graph, only
 * updates the access state, so a missing or denied engine is never stored as an empty map. While the policy of the node
 * has the `trafficSummary` capability switched off, the map is stored without observed edges and traffic, and the
 * observed part of the stored map is withdrawn.
 */
@Injectable()
@SectionSink()
export class ServiceMapSink implements SampleSectionSink<ServiceMapSection> {
    readonly section = 'serviceMap'
    readonly schema = ServiceMapSectionSchema

    constructor(private readonly store: ServiceMapStore) {}

    async ingest({
        client,
        node,
        receivedAt,
        payload,
        revoked,
    }: SampleSectionContext<ServiceMapSection>): Promise<void> {
        await this.store.record(client, node.id, payload, receivedAt, !revoked.has('trafficSummary'))
    }

    async withdraw({ client, nodeId }: SectionWithdrawal): Promise<void> {
        await this.store.withdrawTraffic(client, nodeId)
    }
}
