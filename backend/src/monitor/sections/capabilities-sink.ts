import { Injectable } from '@nestjs/common'
import {
    AgentCapabilitiesSchema,
    revokedByReport,
    sectionIsCurrent,
    type AgentCapabilities,
} from '@fullstack-starter/shared'
import { NodeControlStore } from '../control/node-control-store.js'
import {
    SampleSectionRegistry,
    SectionSink,
    type SampleSectionContext,
    type SampleSectionSink,
} from './section-sink.js'

/**
 * Stores the capability report of the `capabilities` section in the node row, where the control state reads it. A
 * stored report that switches an opt-in capability off also withdraws what the node still holds of that section.
 */
@Injectable()
@SectionSink()
export class CapabilitiesSink implements SampleSectionSink<AgentCapabilities> {
    readonly section = 'capabilities'
    readonly schema = AgentCapabilitiesSchema
    readonly persist = false

    constructor(
        private readonly nodes: NodeControlStore,
        private readonly registry: SampleSectionRegistry,
    ) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<AgentCapabilities>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        if (!(await this.nodes.recordCapabilities(client, node.id, payload, receivedAt))) return
        const capabilities = revokedByReport(payload)
        if (capabilities.length === 0) return
        await this.registry.withdraw({ client, nodeId: node.id, userId: node.user_id, capabilities, receivedAt })
    }
}
