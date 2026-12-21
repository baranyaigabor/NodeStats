/**
 * The paired server node behind the local desktop machine. The desktop shell reads the local machine straight from
 * its collector, which has no server, so the panels that work through the server (cleanup, benchmark, drift log)
 * cannot use the local data. The same machine is usually also a node of the account the app is signed in to, and
 * that node carries the sections, the capability view and the stored history those panels need. This module decides
 * which scope a panel reads: the local machine for everything the collector answers itself, the paired node for the
 * panels that declare `requiresServer`, except the panels that bring their own local transport.
 * @module
 */
import type { NodeCapabilityStatus } from '@fullstack-starter/shared'

/** The server node of the account that stands for the local desktop machine. */
export interface PairedHost {
    /** Id of the node on the server. */
    readonly nodeId: string
    /** Capability view of the node, `undefined` for a node that never reported one. */
    readonly capabilities?: NodeCapabilityStatus
}

/** The part of the host scope that decides which node a panel reads. */
export interface PairableScope {
    readonly nodeId: string
    readonly local: boolean
    readonly capabilities?: NodeCapabilityStatus
    readonly paired?: PairedHost
}

/**
 * The paired server node of the local machine.
 * @param scope Scope of the host detail.
 * @returns The paired node, or `undefined` for a server node and for a local machine without a paired node.
 */
export function pairedHostOf(scope: PairableScope): PairedHost | undefined {
    return scope.local ? scope.paired : undefined
}

/**
 * The scope the panels that work through the server read. On the local machine with a paired node it is the paired
 * node: its id, its capability view and the server transport. In every other case it is the scope itself.
 * @param scope Scope of the host detail.
 */
export function serverBackedScope<Scope extends PairableScope>(scope: Scope): Scope {
    const paired = pairedHostOf(scope)
    if (paired === undefined) return scope
    return { ...scope, nodeId: paired.nodeId, local: false, capabilities: paired.capabilities }
}

/**
 * Whether a panel reads the paired server node instead of the node the host detail shows. A panel with a local
 * transport keeps the local machine.
 * @param definition Declaration of the panel.
 * @param scope Scope of the host detail.
 */
export function readsPairedHost(
    definition: { readonly requiresServer?: boolean; readonly localTransport?: boolean },
    scope: PairableScope,
): boolean {
    return definition.requiresServer === true && definition.localTransport !== true && pairedHostOf(scope) !== undefined
}
