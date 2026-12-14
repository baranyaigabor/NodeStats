/**
 * Explains why an opt-in section has no data. The network sections are off by default on an agent, and the server
 * knows which of them the policy of the agent allows from its capability view. A panel that reads one of them
 * declares the capability view, so it stays mounted while the section itself is missing and can say what to do.
 * @module
 */
import { TRAFFIC_SUMMARY_CONFIG_KEY, type NodeCapabilityStatus } from '@fullstack-starter/shared'
import { hasSectionData, type NodeSection } from '@/lib/monitor/sections/section-model'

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

/**
 * Reads one policy flag from the capability view of the node, the effective capabilities the control API reports.
 * A node that never reported, a report that went stale, a host older than the flag and a flag the report does not
 * name all read as `unreported`, never as off. The flag is off only where the agent policy switched it off.
 * @param capabilities Capability view of the node, `undefined` while nothing is known about it.
 * @param capability Flag to read.
 */
export function readPolicyFlag(
    capabilities: NodeCapabilityStatus | undefined,
    capability: OptInCapability,
): PolicyFlag {
    if (capabilities?.state !== 'current') return 'unreported'
    if (capabilities.effective[capability]) return 'on'
    return capabilities.reasons[capability] === 'capabilityMissing' ? 'off' : 'unreported'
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
 * Explains a section that has no data. A section that has data needs no explanation. A section the server withholds
 * because the policy switched its capability off reads `denied`, and the policy flag says why, so it is explained as
 * switched off rather than as unreadable.
 * @param input The section, the policy flag and the wording of the data.
 * @returns The explanation, or `undefined` when the section has data.
 */
export function explainMissingSection(input: GapInput): GapExplanation | undefined {
    const { section, subject } = input
    if (section !== undefined && hasSectionData(section)) return undefined
    const freshness = section?.freshness
    switch (freshness) {
        case 'denied':
            if (input.flag === 'off') return missingExplanation(input)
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
