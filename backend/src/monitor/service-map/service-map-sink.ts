import { Injectable } from '@nestjs/common'
import { ServiceMapSectionSchema, type ServiceMapSection } from '@fullstack-starter/shared'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from '../sections/section-sink.js'
import { ServiceMapStore } from './service-map-store.js'

/**
 * Stores the service map of the `serviceMap` section. A delivery that is not current, or that carries no graph, only
 * updates the access state, so a missing or denied engine is never stored as an empty map.
 */
@Injectable()
@SectionSink()
export class ServiceMapSink implements SampleSectionSink<ServiceMapSection> {
    readonly section = 'serviceMap'
    readonly schema = ServiceMapSectionSchema

    constructor(private readonly store: ServiceMapStore) {}

    async ingest({ client, node, receivedAt, payload }: SampleSectionContext<ServiceMapSection>): Promise<void> {
        await this.store.record(client, node.id, payload, receivedAt)
    }
}
