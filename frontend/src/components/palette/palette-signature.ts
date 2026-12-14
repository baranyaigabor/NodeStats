import type { Folder, NodeInfo } from '@/components/monitor/data'

/** Facts about the workspace that decide which palette entries exist. */
export interface WorkspaceSignatureInput {
    readonly account: string | null
    readonly machine?: NodeInfo
    readonly remoteNodes: readonly NodeInfo[]
    readonly folders: readonly Folder[]
    readonly localWorkloadControl: boolean
    readonly localTaskControl: boolean
}

function reportedCapabilities(node: NodeInfo): unknown {
    return 'capabilities' in node ? node.capabilities : undefined
}

function nodeFacts(node: NodeInfo) {
    return [
        node.id,
        node.name,
        node.folderId,
        node.platform,
        node.osVersion,
        node.hostname,
        node.arch,
        node.workload,
        node.desktopApp,
        reportedCapabilities(node),
        node.workloads?.map((item) => [
            item.id,
            item.name,
            item.kind,
            item.level,
            item.running,
            item.stateKnown,
            item.control,
            item.deployment,
            item.composeProject,
            item.composeService,
        ]),
    ]
}

/**
 * Condenses the workspace into a string that changes only when an entry would change. Live readings, storage
 * numbers and timestamps are left out, so the frequent polling does not rebuild the whole catalog.
 * @param input Workspace facts.
 * @returns Comparable signature.
 */
export function workspaceSignature(input: WorkspaceSignatureInput): string {
    return JSON.stringify([
        input.account,
        input.localWorkloadControl,
        input.localTaskControl,
        input.folders.map((folder) => [folder.id, folder.name]),
        input.machine ? nodeFacts(input.machine) : null,
        input.remoteNodes.map(nodeFacts),
    ])
}
