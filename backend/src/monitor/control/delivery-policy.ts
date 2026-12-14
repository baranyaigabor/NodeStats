import {
    capabilityForCommand,
    type CapabilityDenialReason,
    type ControlCommandRequest,
    type NodeCapabilityStatus,
} from '@fullstack-starter/shared'

/**
 * Why a command that is already queued must not reach the agent, or `undefined` when it may be delivered.
 * Agents without a report keep the legacy behavior: the agent itself decides, as it always did.
 */
export function deliveryDenial(
    status: NodeCapabilityStatus,
    command: ControlCommandRequest,
): CapabilityDenialReason | undefined {
    if (status.state === 'legacy' || status.state === 'unknown') return undefined
    const capability = capabilityForCommand(command)
    if (capability === null) return undefined
    return status.effective[capability] ? undefined : (status.reasons[capability] ?? 'unknown')
}
