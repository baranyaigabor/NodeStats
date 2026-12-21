import { capabilityGate, type NodeCapabilityStatus } from '@fullstack-starter/shared'
import { operationGate, type OperationGate } from '../operation-gate'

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
