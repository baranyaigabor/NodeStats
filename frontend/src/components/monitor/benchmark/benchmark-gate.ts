import { capabilityGate, type NodeCapabilityStatus } from '@fullstack-starter/shared'
import { operationGate, type OperationGate } from '../operation-gate'

/** Gate of the stress and stability controls, with whether the reason is the switch the user can turn on. */
export type StressGate = OperationGate & { switchedOff: boolean }

/** Words shown when the host has the stress capability switched off. */
export const STRESS_OFF_REASON =
    'Stress and stability tests are switched off on this host. Switch on "Run stress and stability tests" (allow_stress) in its agent settings.'

/**
 * Decides whether the benchmark controls are usable. A server node follows the capability view the server built
 * from the control channel. The local machine has no control channel: its collector refuses a run it does not
 * allow and says why, so the controls stay usable until the capability view the collector reported denies it.
 * @param local Whether the node is the local desktop machine.
 * @param status Capability view of the node, if there is one.
 * @returns Whether the controls are enabled and the reason they are not.
 */
export function benchmarkGate(local: boolean, status: NodeCapabilityStatus | undefined): OperationGate {
    if (!local) return operationGate(status, 'benchmark')
    const gate = capabilityGate(status, 'benchmark')
    return gate.enabled ? { enabled: true, reason: null } : { enabled: false, reason: gate.reason ?? null }
}

/**
 * Decides whether the stress and stability controls are usable. It is the separate `allow_stress` capability, never
 * the benchmark one: a host may allow the short standard test and refuse a long load. When the host reports the
 * capability as switched off, the reason names the switch and `switchedOff` lets the panel link to the settings.
 * @param local Whether the node is the local desktop machine.
 * @param status Capability view of the node, if there is one.
 * @returns Whether the controls are enabled, the reason they are not and whether the reason is the switch.
 */
export function stressGate(local: boolean, status: NodeCapabilityStatus | undefined): StressGate {
    const gate: OperationGate = local ? localStressGate(status) : operationGate(status, 'stress')
    const switchedOff = !gate.enabled && status?.reasons.stress === 'capabilityMissing'
    return switchedOff ? { enabled: false, reason: STRESS_OFF_REASON, switchedOff } : { ...gate, switchedOff }
}

function localStressGate(status: NodeCapabilityStatus | undefined): OperationGate {
    const gate = capabilityGate(status, 'stress')
    return gate.enabled ? { enabled: true, reason: null } : { enabled: false, reason: gate.reason ?? null }
}
