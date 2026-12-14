import { legacyPinnedNode, orderByPins, prunePins, togglePin } from '@fullstack-starter/shared/workspace-panel'
import { localNodeId, type DesktopPreferences, type TrayNode } from '@/lib/native/desktop'
import { resolvePins } from './panel-data'

/**
 * Stores a pin list in the preferences together with the single featured node older versions read.
 *
 * @param preferences Current preferences.
 * @param pins New pin list.
 * @returns The preferences with the pins applied.
 */
export function withPins(preferences: DesktopPreferences, pins: readonly string[]): DesktopPreferences {
    return { ...preferences, pinnedNodes: [...pins], pinnedNode: legacyPinnedNode(pins, localNodeId) }
}

/**
 * Pins or unpins a node as requested from the quick panel.
 *
 * @param preferences Current preferences.
 * @param nodeId Node to change.
 * @param pinned Whether the node should end up pinned.
 * @returns The new preferences, or `undefined` when nothing changes, for example at the pin limit.
 */
export function togglePinPreferences(
    preferences: DesktopPreferences,
    nodeId: string,
    pinned: boolean,
): DesktopPreferences | undefined {
    const pins = togglePin(preferences.pinnedNodes, nodeId, pinned)
    return JSON.stringify(pins) === JSON.stringify(preferences.pinnedNodes) ? undefined : withPins(preferences, pins)
}

/**
 * Drops the pins of nodes that no longer exist so they stop taking one of the pin slots.
 *
 * @param preferences Current preferences.
 * @param knownIds Ids of the nodes the workspace currently lists, including this machine.
 * @returns The new preferences, or `undefined` when every pin is still known.
 */
export function prunePinPreferences(
    preferences: DesktopPreferences,
    knownIds: ReadonlySet<string>,
): DesktopPreferences | undefined {
    const pins = prunePins(preferences.pinnedNodes, knownIds)
    return pins.length === preferences.pinnedNodes.length ? undefined : withPins(preferences, pins)
}

/**
 * Orders the nodes of the quick panel: pinned nodes in pin order first, then the local machine, then the remote
 * nodes in the order the workspace returned them.
 *
 * @param local The entry of this machine, when the desktop collector runs.
 * @param remote Remote entries in workspace order.
 * @param pins Pinned node ids in pin order.
 * @param localAliases Ids that identify this machine besides the local node id.
 * @returns The ordered nodes.
 */
export function arrangePanelNodes(
    local: TrayNode | undefined,
    remote: readonly TrayNode[],
    pins: readonly string[],
    localAliases: ReadonlySet<string> = new Set(),
): TrayNode[] {
    return orderByPins(local ? [local, ...remote] : remote, resolvePins(pins, localAliases))
}
