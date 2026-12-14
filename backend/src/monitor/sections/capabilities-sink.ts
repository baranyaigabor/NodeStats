import { Injectable } from '@nestjs/common'
import { AgentCapabilitiesSchema, sectionIsCurrent, type AgentCapabilities } from '@fullstack-starter/shared'
import { NodeControlStore } from '../control/node-control-store.js'
import { SectionSink, type SampleSectionContext, type SampleSectionSink } from './section-sink.js'

/** Stores the capability report of the `capabilities` section in the node row, where the control state reads it. */
@Injectable()
@SectionSink()
export class CapabilitiesSink implements SampleSectionSink<AgentCapabilities> {
    readonly section = 'capabilities'
    readonly schema = AgentCapabilitiesSchema
    readonly persist = false

    constructor(private readonly nodes: NodeControlStore) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<AgentCapabilities>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.nodes.recordCapabilities(client, node.id, payload, receivedAt)
    }
}
