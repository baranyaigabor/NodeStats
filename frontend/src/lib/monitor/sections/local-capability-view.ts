/**
 * Capability view of the local desktop machine. A paired node gets its view from the server, which builds it from
 * the capability report of the agent. The local machine has no server in between, but its collector reports the
 * same report as the `capabilities` section, so the view is derived from that section with the same rules.
 * @module
 */
import {
    AgentCapabilitiesSchema,
    GATED_CAPABILITIES,
    capabilityDenial,
    type EffectiveCapabilities,
    type NodeCapabilityStatus,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from './section-payload'
import type { NodeSection } from './section-model'
import { sectionByName } from './section-resource'

/** Name of the section the agent reports its capability report in. */
export const CAPABILITIES_SECTION = 'capabilities'

/**
 * Derives the capability view of the local desktop machine from its `capabilities` section. Only a current
 * section counts: a section that is missing, stale or does not match the report contract leaves the view
 * undefined, so the panels read the policy flags as "not reported" instead of as switched off.
 * @param sections Sections of the local desktop machine.
 * @returns The capability view, or `undefined` while the collector has not reported its capabilities.
 */
export function localCapabilityView(sections: readonly NodeSection[]): NodeCapabilityStatus | undefined {
    const section = sectionByName(sections, CAPABILITIES_SECTION)
    if (section.freshness !== 'current') return undefined
    const report = parseSectionPayload(section, AgentCapabilitiesSchema)
    if (report === undefined) return undefined
    const effective = {} as EffectiveCapabilities
    const reasons: NodeCapabilityStatus['reasons'] = {}
    for (const capability of GATED_CAPABILITIES) {
        const denial = capabilityDenial(report, capability)
        effective[capability] = denial === undefined
        if (denial !== undefined) reasons[capability] = denial
    }
    return {
        state: 'current',
        connected: false,
        readOnly: report.readOnly,
        agentVersion: report.agentVersion,
        reportedAt: report.reportedAt,
        effective,
        reasons,
    }
}
