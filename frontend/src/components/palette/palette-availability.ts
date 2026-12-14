import { z } from 'zod'
import type { MonitorWorkload, WorkloadOperation } from '@fullstack-starter/shared'
import type { PaletteAvailability, PaletteDisabledCode } from './palette-types'

const effectiveCapabilitiesSchema = z.object({
    processKill: z.boolean().optional(),
    dockerControl: z.boolean().optional(),
    kubernetesControl: z.boolean().optional(),
    logRead: z.boolean().optional(),
})

/**
 * Subset of the agent capability report (`docs/spec/contracts.md`) that the palette needs.
 * Missing keys mean "not reported" and never block an entry; only an explicit `false` does.
 */
export const NodeCapabilitiesSchema = z.object({
    readOnly: z.boolean().optional(),
    effective: effectiveCapabilitiesSchema.optional(),
})

/** Parsed capability report of one node. */
export type NodeCapabilities = z.infer<typeof NodeCapabilitiesSchema>

type EffectiveCapability = keyof z.infer<typeof effectiveCapabilitiesSchema>

const CAPABILITY_LABELS: Record<EffectiveCapability, string> = {
    processKill: 'force quitting processes',
    dockerControl: 'Docker control',
    kubernetesControl: 'Kubernetes control',
    logRead: 'reading logs',
}

const DISABLED_MESSAGES: Record<Exclude<PaletteDisabledCode, 'capability-missing' | 'local-disabled'>, string> = {
    'signed-out': 'Log in to use this action.',
    offline: 'The node is offline or its data is stale.',
    'read-only': 'This node is read-only.',
    unsupported: 'This workload type cannot be controlled.',
}

/**
 * Reads the optional `capabilities` field of a node. The field is absent on nodes that still run an
 * older agent, so malformed or missing data is "unknown" (`null`) and never "denied".
 * @param node Node payload as received from the API.
 * @returns Parsed capabilities, or `null` when the node did not report usable ones.
 */
export function readNodeCapabilities(node: unknown): NodeCapabilities | null {
    if (typeof node !== 'object' || node === null || !('capabilities' in node)) return null
    const parsed = NodeCapabilitiesSchema.safeParse(node.capabilities)
    return parsed.success ? parsed.data : null
}

/** Everything the availability rules need to know about one node. */
export interface NodeActionContext {
    readonly signedIn: boolean
    readonly local: boolean
    /** Local desktop opt-in for workload controls. Ignored for paired nodes. */
    readonly localWorkloadControl: boolean
    /** Local desktop opt-in for task management. Ignored for paired nodes. */
    readonly localTaskControl: boolean
    readonly capabilities: NodeCapabilities | null
    /** Freshness check evaluated on demand, so an entry that went stale while the palette was open is caught. */
    isOnline(): boolean
}

/** Availability rules of the actions of one node. */
export interface NodeActionPolicy {
    workloadAction(kind: MonitorWorkload['kind'], operation: WorkloadOperation): PaletteAvailability
    forceQuit(): PaletteAvailability
}

function disabled(code: keyof typeof DISABLED_MESSAGES): PaletteAvailability {
    return { enabled: false, code, reason: DISABLED_MESSAGES[code] }
}

function localDisabled(feature: string): PaletteAvailability {
    return { enabled: false, code: 'local-disabled', reason: `Enable ${feature} in Settings → This machine first.` }
}

function capabilityMissing(capability: EffectiveCapability): PaletteAvailability {
    return {
        enabled: false,
        code: 'capability-missing',
        reason: `The agent policy does not allow ${CAPABILITY_LABELS[capability]}.`,
    }
}

function workloadCapability(kind: MonitorWorkload['kind'], operation: WorkloadOperation): EffectiveCapability | null {
    if (operation === 'logs') return 'logRead'
    switch (kind) {
        case 'docker':
            return 'dockerControl'
        case 'kubernetes':
            return 'kubernetesControl'
        case 'vm':
            return null
        default: {
            const unreachable: never = kind
            return unreachable
        }
    }
}

function capabilityVerdict(
    capabilities: NodeCapabilities | null,
    capability: EffectiveCapability,
    writes: boolean,
): PaletteAvailability {
    if (writes && capabilities?.readOnly === true) return disabled('read-only')
    return capabilities?.effective?.[capability] === false ? capabilityMissing(capability) : { enabled: true }
}

/**
 * Creates the availability rules of one node. The rules mirror the gates of the existing flows:
 * a signed-in account, the local desktop opt-ins, a fresh node, then the reported capabilities.
 * @param context Facts about the node.
 * @returns Policy that evaluates workload actions and force quit.
 */
export function createNodeActionPolicy(context: NodeActionContext): NodeActionPolicy {
    return {
        workloadAction(kind, operation) {
            const capability = workloadCapability(kind, operation)
            if (capability === null) return disabled('unsupported')
            if (!context.signedIn) return disabled('signed-out')
            if (context.local && !context.localWorkloadControl) return localDisabled('workload controls')
            if (!context.isOnline()) return disabled('offline')
            return capabilityVerdict(context.capabilities, capability, operation !== 'logs')
        },
        forceQuit() {
            if (context.local && !context.localTaskControl) return localDisabled('task management')
            if (!context.local && !context.signedIn) return disabled('signed-out')
            if (!context.isOnline()) return disabled('offline')
            return capabilityVerdict(context.capabilities, 'processKill', true)
        },
    }
}
