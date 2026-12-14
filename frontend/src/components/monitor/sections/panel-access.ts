/**
 * Capability gate of a panel. A panel that needs a control capability follows the same rule as the controls of
 * the node: a host that never reported its capabilities keeps the panel, a host that offers the action never
 * shows a panel for it, and every other denial is shown as permission missing with its reason.
 * @module
 */
import { capabilityGate, type NodeCapabilityStatus } from '@fullstack-starter/shared'
import type { SectionPanelDefinition } from './section-types'

/** Whether and how a panel is offered on a node. */
export type PanelAccess =
    { readonly kind: 'allowed' } | { readonly kind: 'hidden' } | { readonly kind: 'denied'; readonly reason: string }

const ALLOWED: PanelAccess = { kind: 'allowed' }
const HIDDEN: PanelAccess = { kind: 'hidden' }
const DEFAULT_DENIAL = 'This host does not allow this.'

/**
 * Decides how a panel is offered on a node.
 * @param definition The panel.
 * @param capabilities Capability view of the node, `undefined` for a node that never reported one.
 */
export function panelAccess(
    definition: Pick<SectionPanelDefinition, 'requiresCapability'>,
    capabilities: NodeCapabilityStatus | undefined,
): PanelAccess {
    if (definition.requiresCapability === undefined) return ALLOWED
    const gate = capabilityGate(capabilities, definition.requiresCapability)
    if (!gate.visible) return HIDDEN
    return gate.enabled ? ALLOWED : { kind: 'denied', reason: gate.reason ?? DEFAULT_DENIAL }
}
