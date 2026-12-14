/**
 * Explains why an opt-in section has no data. The three network sections are off by default on an agent, and the
 * agent reports which of them its policy allows in the `capabilities` section. A panel that reads one of them
 * also reads `capabilities`, so it stays mounted while the section itself is missing and can say what to do.
 * @module
 */
import { z } from 'zod'
import { TRAFFIC_SUMMARY_CONFIG_KEY } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { hasSectionData, type NodeSection } from '@/lib/monitor/sections/section-model'
import { lenient } from './tolerant'

/** Policy capabilities that switch an opt-in reading on, with the `config.toml` key that sets each one. */
export const OPT_IN_CONFIG_KEYS = {
    networkInventory: 'allow_network_inventory',
    vpnInventory: 'allow_vpn_inventory',
    auditEvents: 'allow_audit_events',
    trafficSummary: TRAFFIC_SUMMARY_CONFIG_KEY,
} as const

/** A policy capability that gates a network section. */
export type OptInCapability = keyof typeof OPT_IN_CONFIG_KEYS

/** What the agent policy says about one capability: allowed, switched off, or not reported at all. */
export type PolicyFlag = 'on' | 'off' | 'unreported'

/** Title and sentence that explain a section without data. */
export interface GapExplanation {
    readonly state: 'off' | 'waiting' | 'unreported' | 'denied' | 'unsupported'
    readonly title: string
    readonly detail: string
}

/** What the explanation needs to know about the section. */
export interface GapInput {
    readonly section: NodeSection | undefined
    readonly capability: OptInCapability
    readonly flag: PolicyFlag
    /** Noun phrase of the data, for example `Listener inventory`. */
    readonly subject: string
    /** What a denied read means for this section and how to fix it. */
    readonly deniedHint: string
    /** Why the section is missing on a platform that does not have it. */
    readonly unsupportedHint: string
}

const PolicyWireSchema = z.object({
    policy: lenient(
        z.object({
            networkInventory: lenient(z.boolean()),
            vpnInventory: lenient(z.boolean()),
            auditEvents: lenient(z.boolean()),
            trafficSummary: lenient(z.boolean()),
        }),
    ),
})

/**
 * Reads one policy flag from the `capabilities` section. A host that never reported the flag, because it is
 * older or the server dropped the key, reads as `unreported`, never as off.
 * @param capabilities The `capabilities` section of the node.
 * @param capability Flag to read.
 */
export function readPolicyFlag(capabilities: NodeSection | undefined, capability: OptInCapability): PolicyFlag {
    const value = parseSectionPayload(capabilities, PolicyWireSchema)?.policy?.[capability]
    if (value === undefined) return 'unreported'
    return value ? 'on' : 'off'
}

function configHint(capability: OptInCapability): string {
    return `Set ${OPT_IN_CONFIG_KEYS[capability]} = true in the config.toml of the agent (policy capability ${capability}) and restart it.`
}

function missingExplanation({ capability, flag, subject }: GapInput): GapExplanation {
    switch (flag) {
        case 'off':
            return {
                state: 'off',
                title: `${subject} is switched off`,
                detail: `This inventory is opt-in and the policy of this host does not allow it. ${configHint(capability)}`,
            }
        case 'on':
            return {
                state: 'waiting',
                title: `${subject} is enabled, nothing reported yet`,
                detail: 'The policy allows it. The first report arrives within one collection interval.',
            }
        case 'unreported':
            return {
                state: 'unreported',
                title: `${subject} has not been reported`,
                detail: `This inventory is opt-in. If it is switched off on the host: ${configHint(capability)}`,
            }
        default: {
            const unreachable: never = flag
            return unreachable
        }
    }
}

/**
 * Explains a section that has no data. A section that has data needs no explanation.
 * @param input The section, the policy flag and the wording of the data.
 * @returns The explanation, or `undefined` when the section has data.
 */
export function explainMissingSection(input: GapInput): GapExplanation | undefined {
    const { section, subject } = input
    if (section !== undefined && hasSectionData(section)) return undefined
    const freshness = section?.freshness
    switch (freshness) {
        case 'denied':
            return { state: 'denied', title: `${subject} is not readable`, detail: input.deniedHint }
        case 'unsupported':
            return { state: 'unsupported', title: `${subject} is not available here`, detail: input.unsupportedHint }
        case 'current':
        case 'stale':
        case 'unknown':
        case undefined:
            return missingExplanation(input)
        default: {
            const unreachable: never = freshness
            return unreachable
        }
    }
}
