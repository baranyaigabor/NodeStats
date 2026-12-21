/**
 * Explains why an opt-in section has no data. The network sections are off by default on an agent, and the server
 * knows which of them the policy of the agent allows from its capability view. A panel that reads one of them
 * declares the capability view, so it stays mounted while the section itself is missing and can say what to do.
 * @module
 */
import { TRAFFIC_SUMMARY_CONFIG_KEY, type NodeCapabilityStatus } from '@fullstack-starter/shared'
import { hasSectionData, type NodeSection } from '@/lib/monitor/sections/section-model'
import type { AgentSettingsGroupId } from '@/lib/native/agent-settings'

/** Policy capabilities that switch an opt-in reading on, with the `config.toml` key that sets each one. */
export const OPT_IN_CONFIG_KEYS = {
    networkInventory: 'allow_network_inventory',
    vpnInventory: 'allow_vpn_inventory',
    auditEvents: 'allow_audit_events',
    trafficSummary: TRAFFIC_SUMMARY_CONFIG_KEY,
} as const

/** The group of the desktop agent settings that switches each capability on. */
export const OPT_IN_SETTINGS_GROUPS: Readonly<Record<keyof typeof OPT_IN_CONFIG_KEYS, AgentSettingsGroupId>> = {
    networkInventory: 'network',
    vpnInventory: 'network',
    auditEvents: 'audit',
    trafficSummary: 'network',
}

/** A policy capability that gates a network section. */
export type OptInCapability = keyof typeof OPT_IN_CONFIG_KEYS

/**
 * What the agent policy says about one capability: allowed, switched off, not reported (yet or lately), or the host
 * has no capability view at all, which only an agent that predates the capability report is.
 */
export type PolicyFlag = 'on' | 'off' | 'unreported' | 'legacy'

/** First agent version that reports the opt-in inventories and the capability view. */
export const MIN_INVENTORY_AGENT_VERSION = '0.3.0'

/** Where the config file of the agent that reports for the local desktop machine lives, by platform of the shell. */
export const LOCAL_CONFIG_PATHS: ReadonlyMap<string, string> = new Map([
    ['darwin', '~/Library/Application Support/NodeStats/config.toml'],
    ['win32', '%LOCALAPPDATA%\\NodeStats\\config.toml'],
    ['linux', '~/.config/NodeStats/config.toml'],
])

const GENERIC_LOCAL_CONFIG_PATH = 'config.toml in the NodeStats folder of your user configuration directory'

/** The agent behind the data of the local desktop machine, which reads its config file without a restart. */
export interface LocalAgent {
    /** Platform of the desktop shell as Node names it, `undefined` when the shell does not say. */
    readonly platform: string | undefined
}

/** Title and sentence that explain a section without data. */
export interface GapExplanation {
    readonly state: 'off' | 'waiting' | 'unreported' | 'denied' | 'unsupported'
    readonly title: string
    readonly detail: string
    /** Group of the desktop agent settings that fixes it. Set only for the local desktop machine. */
    readonly settings?: AgentSettingsGroupId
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
    /** Set for the local desktop machine, so the hint names its own config file instead of the config of a remote agent. */
    readonly localAgent?: LocalAgent
}

/**
 * Reads one policy flag from the capability view of the node, the effective capabilities the control API reports.
 * A report that went stale, a host older than the flag and a flag the report does not name all read as
 * `unreported`, never as off. A host without any capability view reads as `legacy`, because every agent that
 * supports the opt-in inventories reports one. The flag is off only where the agent policy switched it off.
 * @param capabilities Capability view of the node, `undefined` while nothing is known about it.
 * @param capability Flag to read.
 */
export function readPolicyFlag(
    capabilities: NodeCapabilityStatus | undefined,
    capability: OptInCapability,
): PolicyFlag {
    if (capabilities === undefined || capabilities.state === 'legacy') return 'legacy'
    if (capabilities.state !== 'current') return 'unreported'
    if (capabilities.effective[capability]) return 'on'
    return capabilities.reasons[capability] === 'capabilityMissing' ? 'off' : 'unreported'
}

/**
 * The path of the config file of the local desktop agent.
 * @param platform Platform of the desktop shell.
 */
export function localConfigPath(platform: string | undefined): string {
    return (platform === undefined ? undefined : LOCAL_CONFIG_PATHS.get(platform)) ?? GENERIC_LOCAL_CONFIG_PATH
}

function configHint(capability: OptInCapability, localAgent: LocalAgent | undefined): string {
    const key = OPT_IN_CONFIG_KEYS[capability]
    if (localAgent === undefined) {
        return `Set ${key} = true in the config.toml of the agent (policy capability ${capability}) and restart it.`
    }
    return `Set ${key} = true in ${localConfigPath(localAgent.platform)} (policy capability ${capability}), and create the file if it does not exist. The desktop app reads it again within seconds, so nothing needs a restart.`
}

function legacyDetail(capability: OptInCapability, localAgent: LocalAgent | undefined): string {
    const [reporter, updated] = localAgent === undefined ? ['An agent', 'the agent'] : ['A desktop app', 'the app']
    return `This host reports no capability view. ${reporter} older than ${MIN_INVENTORY_AGENT_VERSION} never does, and it cannot report this inventory. Update ${updated} to ${MIN_INVENTORY_AGENT_VERSION} or newer first. Then, if it stays missing: ${configHint(capability, localAgent)}`
}

function describeMissing({ capability, flag, subject, localAgent }: GapInput): GapExplanation {
    switch (flag) {
        case 'off':
            return {
                state: 'off',
                title: `${subject} is switched off`,
                detail: `This inventory is opt-in and the policy of this host does not allow it. ${configHint(capability, localAgent)}`,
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
                detail: `This inventory is opt-in. If it is switched off on the host: ${configHint(capability, localAgent)}`,
            }
        case 'legacy':
            return {
                state: 'unreported',
                title: `${subject} has not been reported`,
                detail: legacyDetail(capability, localAgent),
            }
        default: {
            const unreachable: never = flag
            return unreachable
        }
    }
}

function missingExplanation(input: GapInput): GapExplanation {
    const explanation = describeMissing(input)
    const switchable = explanation.state === 'off' || explanation.state === 'unreported'
    if (input.localAgent === undefined || !switchable) return explanation
    return { ...explanation, settings: OPT_IN_SETTINGS_GROUPS[input.capability] }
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
