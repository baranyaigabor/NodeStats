import { capabilityGate, type ControlCapability, type NodeCapabilityStatus } from '@fullstack-starter/shared'

/** The operations that run on a host only after an explicit request and only where the host allows them. */
export type OperationFeature = Extract<ControlCapability, 'benchmark' | 'stress' | 'cleanup'>

/** Whether a control is usable and, when it is not, the sentence that explains why. */
export type OperationGate = { enabled: boolean; reason: string | null }

const FEATURE_NAMES: Record<OperationFeature, string> = {
    benchmark: 'benchmarks',
    stress: 'stress tests',
    cleanup: 'cleanup',
}

/**
 * Decides whether a benchmark or cleanup control is usable on a host. Both are off by default on the host, so
 * unlike the older controls a host that has not reported its capabilities does not get the benefit of the doubt:
 * the control stays visible, disabled, with the reason.
 * @param status Capability view of the node, if the server sent one.
 * @param feature The operation the control starts.
 * @returns Whether the control is enabled and the reason it is not.
 */
export function operationGate(status: NodeCapabilityStatus | undefined, feature: OperationFeature): OperationGate {
    if (!status || status.state === 'unknown') {
        return { enabled: false, reason: 'The host has not reported what it allows yet.' }
    }
    if (status.state === 'legacy') {
        return {
            enabled: false,
            reason: `This host runs an agent that does not support ${FEATURE_NAMES[feature]}. Update the agent to use it.`,
        }
    }
    if (!status.connected) {
        return { enabled: false, reason: 'The agent is not connected over the control channel.' }
    }
    const gate = capabilityGate(status, feature)
    if (gate.enabled) return { enabled: true, reason: null }
    return { enabled: false, reason: gate.reason ?? 'This host does not allow this action.' }
}
