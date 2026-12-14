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
    'processKill',
    'dockerControl',
    'kubernetesControl',
    'logRead',
    'benchmark',
    'updater',
    'cleanup',
] as const

/** Capabilities that change state on the host and therefore fall under the global read-only override. */
export const WRITE_CAPABILITIES = [
    'processKill',
    'dockerControl',
    'kubernetesControl',
    'benchmark',
    'updater',
    'cleanup',
] as const

export const ControlCapabilitySchema = z.enum(CONTROL_CAPABILITIES)
export type ControlCapability = z.infer<typeof ControlCapabilitySchema>

const flag = z.boolean().default(false)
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
    processKill: flag,
    logRead: flag,
    benchmark: flag,
    updater: flag,
    cleanup: flag,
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
    processKill: flag,
    dockerControl: flag,
    kubernetesControl: flag,
    logRead: flag,
    benchmark: flag,
    updater: flag,
    cleanup: flag,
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
    processKill: CapabilityDenialReasonSchema.optional(),
    dockerControl: CapabilityDenialReasonSchema.optional(),
    kubernetesControl: CapabilityDenialReasonSchema.optional(),
    logRead: CapabilityDenialReasonSchema.optional(),
    benchmark: CapabilityDenialReasonSchema.optional(),
    updater: CapabilityDenialReasonSchema.optional(),
    cleanup: CapabilityDenialReasonSchema.optional(),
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

const engineForCapability = (report: AgentCapabilities, capability: ControlCapability): EngineState => {
    switch (capability) {
        case 'processKill':
            return report.engines.processes
        case 'dockerControl':
            return report.engines.docker
        case 'kubernetesControl':
            return report.engines.kubernetes
        case 'logRead':
            return report.engines.docker === 'available' ? 'available' : report.engines.kubernetes
        case 'benchmark':
        case 'updater':
        case 'cleanup':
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
export function isWriteCapability(capability: ControlCapability): boolean {
    return (WRITE_CAPABILITIES as readonly string[]).includes(capability)
}

/**
 * Explains why a reported capability is unusable, or returns `undefined` when it is usable.
 * Order: read-only override, local policy, engine reachability, then the agent's own `effective` flag.
 */
export function capabilityDenial(
    report: AgentCapabilities,
    capability: ControlCapability,
): CapabilityDenialReason | undefined {
    if (report.readOnly && isWriteCapability(capability)) return 'readOnly'
    if (!report.policy[capability]) return 'capabilityMissing'
    const engine = engineForCapability(report, capability)
    if (engine !== 'available') return engineDenial[engine]
    if (report.effective && !report.effective[capability]) return 'capabilityMissing'
    return undefined
}

/** Recomputes the effective capabilities from policy, engines and read-only, never trusting the reported flags alone. */
export function computeEffectiveCapabilities(report: AgentCapabilities): EffectiveCapabilities {
    return Object.fromEntries(
        CONTROL_CAPABILITIES.map((capability) => [capability, capabilityDenial(report, capability) === undefined]),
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
export function capabilityGate(
    status: NodeCapabilityStatus | undefined,
    capability: ControlCapability,
): CapabilityGate {
    if (!status || (status.state !== 'current' && status.state !== 'stale')) return { visible: true, enabled: true }
    if (status.effective[capability]) return { visible: true, enabled: true }
    const denial = status.reasons[capability] ?? 'unknown'
    return { visible: !HIDDEN_DENIALS.includes(denial), enabled: false, reason: DENIAL_MESSAGES[denial] }
}
