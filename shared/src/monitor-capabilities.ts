import { z } from 'zod'

/** Wire version of the capability report fixed in `docs/spec/contracts.md`. */
export const CAPABILITY_REPORT_VERSION = 1

/** Interval within which an agent re-reports its capabilities even when its policy did not change. */
export const CAPABILITY_REPORT_INTERVAL_MS = 3_600_000

/** Number of missed report intervals after which a stored capability report counts as stale. */
export const CAPABILITY_STALE_FACTOR = 3

/** Age in milliseconds after which the last evidence for a capability report is considered stale. */
export const CAPABILITY_STALE_AFTER_MS = CAPABILITY_REPORT_INTERVAL_MS * CAPABILITY_STALE_FACTOR

/** Capabilities the server can gate. Each one maps to the command kinds documented in the control protocol. */
export const CONTROL_CAPABILITIES = [
    'processRead',
    'processKill',
    'dockerControl',
    'kubernetesControl',
    'logRead',
    'benchmark',
    'stress',
    'updater',
    'cleanup',
    'serviceControl',
] as const

/** Capabilities that change state on the host and therefore fall under the global read-only override. */
export const WRITE_CAPABILITIES = [
    'processKill',
    'dockerControl',
    'kubernetesControl',
    'benchmark',
    'stress',
    'updater',
    'cleanup',
    'serviceControl',
] as const

export const ControlCapabilitySchema = z.enum(CONTROL_CAPABILITIES)
export type ControlCapability = z.infer<typeof ControlCapabilitySchema>

/**
 * Read capabilities that switch an optional inventory section or an optional part of a section of the agent on. They
 * are no command kinds, so they are not part of `CONTROL_CAPABILITIES`, and they are never cleared by read-only mode.
 * A report of an older agent does not carry them: the policy flag is then absent, which is not the same as `false`.
 * `trafficSummary` is off in the agent by default and lets the `serviceMap` section carry observed edges.
 * `startupInventory` is off by default on remote host agents and enabled locally on desktop agents.
 */
export const SECTION_CAPABILITIES = [
    'networkInventory',
    'vpnInventory',
    'auditEvents',
    'trafficSummary',
    'startupInventory',
] as const

export const SectionCapabilitySchema = z.enum(SECTION_CAPABILITIES)
export type SectionCapability = z.infer<typeof SectionCapabilitySchema>

/**
 * The section each section capability switches on. `networkInventory`, `vpnInventory`, `auditEvents` and
 * `startupInventory` gate their section as a whole, so a section the policy switched off carries nothing.
 * `trafficSummary` gates only the observed edges and the traffic summary of `serviceMap`, whose configured part is
 * never opt-in.
 */
export const SECTION_CAPABILITY_SECTIONS = {
    networkInventory: 'listeners',
    vpnInventory: 'meshVpn',
    auditEvents: 'authEvents',
    trafficSummary: 'serviceMap',
    startupInventory: 'startupItems',
} as const satisfies Record<SectionCapability, string>

/** The section capabilities that gate their section as a whole. */
export const WHOLE_SECTION_CAPABILITIES = [
    'networkInventory',
    'vpnInventory',
    'auditEvents',
    'startupInventory',
] as const satisfies readonly SectionCapability[]

export type WholeSectionCapability = (typeof WHOLE_SECTION_CAPABILITIES)[number]

/** Everything the server can gate: the control capabilities followed by the section capabilities. */
export const GATED_CAPABILITIES = [...CONTROL_CAPABILITIES, ...SECTION_CAPABILITIES] as const
export type GatedCapability = ControlCapability | SectionCapability

const flag = z.boolean().default(false)
const optionalFlag = z.boolean().optional()
const timestamp = z.iso.datetime({ offset: true })

/** Reachability of an execution engine as observed by the agent. */
export const EngineStateSchema = z.enum(['available', 'unavailable', 'denied', 'unknown'])
export type EngineState = z.infer<typeof EngineStateSchema>

/** What the local agent policy allows. Missing flags fail closed. */
export const AgentPolicySchema = z.object({
    taskManagement: flag,
    workloadManagement: flag,
    dockerControl: flag,
    kubernetesControl: flag,
    processRead: flag,
    processKill: flag,
    logRead: flag,
    benchmark: flag,
    stress: flag,
    updater: flag,
    cleanup: flag,
    serviceControl: flag,
    networkInventory: optionalFlag,
    vpnInventory: optionalFlag,
    auditEvents: optionalFlag,
    trafficSummary: optionalFlag,
    startupInventory: optionalFlag,
    remoteExec: z.literal(false).default(false),
})

/** What the host can actually reach. Missing engines are unknown. */
export const AgentEnginesSchema = z.object({
    docker: EngineStateSchema.default('unknown'),
    kubernetes: EngineStateSchema.default('unknown'),
    processes: EngineStateSchema.default('unknown'),
})

/** Per capability booleans, as intersected by the agent or recomputed by the server. */
export const EffectiveCapabilitiesSchema = z.object({
    processRead: flag,
    processKill: flag,
    dockerControl: flag,
    kubernetesControl: flag,
    logRead: flag,
    benchmark: flag,
    stress: flag,
    updater: flag,
    cleanup: flag,
    serviceControl: flag,
    networkInventory: optionalFlag,
    vpnInventory: optionalFlag,
    auditEvents: optionalFlag,
    trafficSummary: optionalFlag,
    startupInventory: optionalFlag,
})
export type EffectiveCapabilities = z.infer<typeof EffectiveCapabilitiesSchema>

/** Capability report sent in `MonitorSample.capabilities` and in the control channel `hello` and `capabilities` messages. */
export const AgentCapabilitiesSchema = z.object({
    version: z.literal(CAPABILITY_REPORT_VERSION),
    agentVersion: z.string().trim().min(1).max(64),
    policyRevision: z.string().regex(/^[a-f0-9]{64}$/),
    readOnly: z.boolean(),
    policy: AgentPolicySchema,
    engines: AgentEnginesSchema.default({ docker: 'unknown', kubernetes: 'unknown', processes: 'unknown' }),
    effective: EffectiveCapabilitiesSchema.optional(),
    reportedAt: timestamp,
})
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>

/** Why a capability is not usable. `unknown`, `stale`, missing permission and a real zero stay separate states. */
export const CapabilityDenialReasonSchema = z.enum([
    'unknown',
    'stale',
    'readOnly',
    'capabilityMissing',
    'engineUnavailable',
    'engineDenied',
    'engineUnknown',
    'notSupported',
])
export type CapabilityDenialReason = z.infer<typeof CapabilityDenialReasonSchema>

/** How trustworthy the stored capabilities of a node are. */
export const CapabilityStateSchema = z.enum(['current', 'stale', 'legacy', 'unknown'])
export type CapabilityState = z.infer<typeof CapabilityStateSchema>

const denialReasons = z.object({
    processRead: CapabilityDenialReasonSchema.optional(),
    processKill: CapabilityDenialReasonSchema.optional(),
    dockerControl: CapabilityDenialReasonSchema.optional(),
    kubernetesControl: CapabilityDenialReasonSchema.optional(),
    logRead: CapabilityDenialReasonSchema.optional(),
    benchmark: CapabilityDenialReasonSchema.optional(),
    stress: CapabilityDenialReasonSchema.optional(),
    updater: CapabilityDenialReasonSchema.optional(),
    cleanup: CapabilityDenialReasonSchema.optional(),
    serviceControl: CapabilityDenialReasonSchema.optional(),
    networkInventory: CapabilityDenialReasonSchema.optional(),
    vpnInventory: CapabilityDenialReasonSchema.optional(),
    auditEvents: CapabilityDenialReasonSchema.optional(),
    trafficSummary: CapabilityDenialReasonSchema.optional(),
    startupInventory: CapabilityDenialReasonSchema.optional(),
})

/** Capability view of a node exposed to the UI. The UI enables a control only from `effective`. */
export const NodeCapabilityStatusSchema = z.object({
    state: CapabilityStateSchema,
    connected: z.boolean(),
    readOnly: z.boolean().optional(),
    agentVersion: z.string().optional(),
    reportedAt: timestamp.optional(),
    effective: EffectiveCapabilitiesSchema,
    reasons: denialReasons,
})
export type NodeCapabilityStatus = z.infer<typeof NodeCapabilityStatusSchema>

const engineForCapability = (report: AgentCapabilities, capability: GatedCapability): EngineState => {
    switch (capability) {
        case 'processKill':
            return report.engines.processes
        case 'dockerControl':
            return report.engines.docker
        case 'kubernetesControl':
            return report.engines.kubernetes
        case 'logRead':
            return report.engines.docker === 'available' ? 'available' : report.engines.kubernetes
        case 'processRead':
        case 'benchmark':
        case 'stress':
        case 'updater':
        case 'cleanup':
        case 'serviceControl':
        case 'networkInventory':
        case 'vpnInventory':
        case 'auditEvents':
        case 'trafficSummary':
        case 'startupInventory':
            return 'available'
        default: {
            const unreachable: never = capability
            return unreachable
        }
    }
}

const engineDenial: Record<Exclude<EngineState, 'available'>, CapabilityDenialReason> = {
    unavailable: 'engineUnavailable',
    denied: 'engineDenied',
    unknown: 'engineUnknown',
}

/** True when the capability changes host state and is switched off by the global read-only override. */
export function isWriteCapability(capability: GatedCapability): boolean {
    return (WRITE_CAPABILITIES as readonly string[]).includes(capability)
}

/**
 * The section capabilities that gate a section, as a whole or in part.
 *
 * @param section The section name.
 * @returns The capabilities that gate the section, none for a section that is not opt-in.
 */
export function capabilitiesGatingSection(section: string): SectionCapability[] {
    return SECTION_CAPABILITIES.filter((capability) => SECTION_CAPABILITY_SECTIONS[capability] === section)
}

/**
 * The capability that gates a section as a whole.
 *
 * @param section The section name.
 * @returns The capability, or `undefined` when the section is not gated as a whole.
 */
export function wholeSectionCapabilityOf(section: string): WholeSectionCapability | undefined {
    return WHOLE_SECTION_CAPABILITIES.find((capability) => SECTION_CAPABILITY_SECTIONS[capability] === section)
}

/** True for the read capabilities that switch an inventory section on. */
export function isSectionCapability(capability: GatedCapability): capability is SectionCapability {
    return (SECTION_CAPABILITIES as readonly string[]).includes(capability)
}

/**
 * Explains why a reported capability is unusable, or returns `undefined` when it is usable.
 * Order: read-only override, local policy, engine reachability, then the agent's own `effective` flag.
 * A section capability the report does not mention is `notSupported` (an older agent), a `false` one is
 * `capabilityMissing` (the administrator switched it off), and the agent's `effective` only counts when it names it.
 */
export function capabilityDenial(
    report: AgentCapabilities,
    capability: GatedCapability,
): CapabilityDenialReason | undefined {
    if (report.readOnly && isWriteCapability(capability)) return 'readOnly'
    if (isSectionCapability(capability)) return sectionCapabilityDenial(report, capability)
    if (!report.policy[capability]) return 'capabilityMissing'
    const engine = engineForCapability(report, capability)
    if (engine !== 'available') return engineDenial[engine]
    if (report.effective && !report.effective[capability]) return 'capabilityMissing'
    return undefined
}

function sectionCapabilityDenial(
    report: AgentCapabilities,
    capability: SectionCapability,
): CapabilityDenialReason | undefined {
    const allowed = report.policy[capability]
    if (allowed === undefined) return 'notSupported'
    if (!allowed) return 'capabilityMissing'
    return report.effective?.[capability] === false ? 'capabilityMissing' : undefined
}

/**
 * The section capabilities that a capability report switches off. Only a policy that says so counts: a capability the
 * report does not mention is an older agent, which is not the same as a revoked one.
 *
 * @param report A capability report.
 * @returns The section capabilities whose denial is `capabilityMissing`.
 */
export function revokedByReport(report: AgentCapabilities): SectionCapability[] {
    return SECTION_CAPABILITIES.filter((capability) => capabilityDenial(report, capability) === 'capabilityMissing')
}

/**
 * The section capabilities that the capability view of a node switches off. Only a current view counts, so a node that
 * has not reported lately, a legacy node and an agent that does not know the flag revoke nothing.
 *
 * @param status The capability view of a node.
 * @returns The section capabilities whose reason is `capabilityMissing`.
 */
export function revokedByStatus(
    status: Pick<NodeCapabilityStatus, 'state' | 'reasons'> | undefined,
): SectionCapability[] {
    if (status?.state !== 'current') return []
    return SECTION_CAPABILITIES.filter((capability) => status.reasons[capability] === 'capabilityMissing')
}

/** Recomputes the effective capabilities from policy, engines and read-only, never trusting the reported flags alone. */
export function computeEffectiveCapabilities(report: AgentCapabilities): EffectiveCapabilities {
    return Object.fromEntries(
        GATED_CAPABILITIES.map((capability) => [capability, capabilityDenial(report, capability) === undefined]),
    ) as EffectiveCapabilities
}

/** True when the last evidence for the report is older than the stale window. */
export function capabilitiesStale(seenAtMs: number, nowMs: number): boolean {
    return nowMs - seenAtMs > CAPABILITY_STALE_AFTER_MS
}

/** Decision of the UI for one control: whether to render it, whether it is usable and why it is not. */
export type CapabilityGate = {
    visible: boolean
    enabled: boolean
    reason?: string
}

const HIDDEN_DENIALS: readonly CapabilityDenialReason[] = ['capabilityMissing', 'notSupported']

const DENIAL_MESSAGES: Record<CapabilityDenialReason, string> = {
    unknown: 'The host has not reported what it allows yet.',
    stale: 'The host has not reported its capabilities recently.',
    readOnly: 'The host is in read-only mode.',
    capabilityMissing: 'This host does not allow this action.',
    engineUnavailable: 'The required engine is not available on the host.',
    engineDenied: 'The host has no permission to use the required engine.',
    engineUnknown: 'The state of the required engine is unknown.',
    notSupported: 'This host does not support this action.',
}

/**
 * Decides how the UI shows a control from the capability view of a node.
 * Nodes without a current or stale report (`legacy`, `unknown`, or no view at all) keep the previous behavior.
 * Actions the host never offers are hidden, temporary or explainable denials leave the control disabled.
 */
export function capabilityGate(status: NodeCapabilityStatus | undefined, capability: GatedCapability): CapabilityGate {
    if (!status || (status.state !== 'current' && status.state !== 'stale')) return { visible: true, enabled: true }
    if (status.effective[capability]) return { visible: true, enabled: true }
    const denial = status.reasons[capability] ?? 'unknown'
    return { visible: !HIDDEN_DENIALS.includes(denial), enabled: false, reason: DENIAL_MESSAGES[denial] }
}
