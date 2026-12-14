'use client'

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { supportsTaskManager } from '@fullstack-starter/shared'
import { online, type Folder, type NodeInfo } from '@/components/monitor/data'
import { workloadActionLabels, workloadOperations } from '@/components/monitor/NodeContextMenu'
import { canManageWorkload, workloadHierarchy } from '@/components/monitor/workload-hierarchy'
import { useSession } from '@/lib/use-session'
import { createNodeActionPolicy, readNodeCapabilities } from './palette-availability'
import {
    buildWorkspaceEntries,
    hostViewEntry,
    type PaletteNavigation,
    type PaletteNodeSource,
    type WorkloadActionSupport,
} from './palette-catalog'
import { usePaletteProvider } from './palette-context'
import { workspaceSignature, type WorkspaceSignatureInput } from './palette-signature'
import type { PaletteProvider } from './palette-types'

const WORKSPACE_PROVIDER_ID = 'workspace'

const workloadSupport: WorkloadActionSupport = {
    operations: (item) => (canManageWorkload(item) ? workloadOperations(item) : []),
    label: (operation) => workloadActionLabels[operation],
}

/** Everything the dashboard hands to the palette. */
export interface WorkspacePaletteInput extends WorkspaceSignatureInput {
    readonly navigation: PaletteNavigation
}

type Freshness = ReadonlyMap<string, Pick<NodeInfo, 'lastSeen' | 'refreshIntervalMs'>>

function useLatest<T>(value: T): RefObject<T> {
    const ref = useRef(value)
    useEffect(() => {
        ref.current = value
    })
    return ref
}

function freshnessOf(input: WorkspacePaletteInput): Freshness {
    const nodes = input.machine ? [input.machine, ...input.remoteNodes] : input.remoteNodes
    return new Map(
        nodes.map((node) => [node.id, { lastSeen: node.lastSeen, refreshIntervalMs: node.refreshIntervalMs }]),
    )
}

function delegateNavigation(target: RefObject<PaletteNavigation>): PaletteNavigation {
    return {
        openNode: (nodeId) => target.current.openNode(nodeId),
        openNodeView: (nodeId, view) => target.current.openNodeView(nodeId, view),
        openWorkload: (nodeId, item) => target.current.openWorkload(nodeId, item),
        runWorkloadAction: (nodeId, item, operation) => target.current.runWorkloadAction(nodeId, item, operation),
        openTaskManager: (node, local) => target.current.openTaskManager(node, local),
        openFleet: () => target.current.openFleet(),
        connectNode: () => target.current.connectNode(),
    }
}

function nodeSources(input: WorkspacePaletteInput, freshness: RefObject<Freshness>): PaletteNodeSource[] {
    const folderNames = new Map(input.folders.map((folder: Folder) => [folder.id, folder.name]))
    const scopes = [
        ...(input.machine ? [{ node: input.machine, local: true, folderName: undefined }] : []),
        ...input.remoteNodes.map((node) => ({
            node,
            local: false,
            folderName: node.folderId ? folderNames.get(node.folderId) : undefined,
        })),
    ]
    return scopes.map(({ node, local, folderName }) => ({
        node,
        local,
        folderName,
        branches: workloadHierarchy(node.workloads ?? []),
        taskManager: supportsTaskManager(node, local),
        policy: createNodeActionPolicy({
            signedIn: input.account !== null,
            local,
            localWorkloadControl: input.localWorkloadControl,
            localTaskControl: input.localTaskControl,
            capabilities: readNodeCapabilities(node),
            isOnline: () => {
                const seen = freshness.current.get(node.id)
                return seen !== undefined && online(seen.lastSeen, seen.refreshIntervalMs)
            },
        }),
    }))
}

/**
 * Registers the workspace catalog of the signed-in account: nodes, workloads, host views and quick actions.
 * The catalog is rebuilt only when the structure of the workspace changes, never for live readings, and the
 * entries call the latest navigation callbacks of the dashboard.
 * @param input Workspace facts and the existing flows of the dashboard.
 */
export function useWorkspacePalette(input: WorkspacePaletteInput): void {
    const signature = workspaceSignature(input)
    const [snapshot, setSnapshot] = useState({ signature, input })
    if (snapshot.signature !== signature) setSnapshot({ signature, input })
    const freshness = useLatest(freshnessOf(input))
    const navigationTarget = useLatest(input.navigation)
    const navigation = useMemo(() => delegateNavigation(navigationTarget), [navigationTarget])
    const provider = useMemo<PaletteProvider>(
        () => ({
            id: WORKSPACE_PROVIDER_ID,
            account: snapshot.input.account,
            entries: buildWorkspaceEntries({
                nodes: nodeSources(snapshot.input, freshness),
                support: workloadSupport,
                navigation,
            }),
        }),
        [snapshot, freshness, navigation],
    )
    usePaletteProvider(provider)
}

/** Facts needed to offer the Storage view of the node that is currently open. */
export interface StorageViewPaletteInput {
    readonly nodeId: string
    readonly nodeName: string
    readonly local: boolean
    readonly folderName?: string
    /** Whether the node reports drive health, which is when the Storage view exists. */
    readonly available: boolean
    readonly open: () => void
}

/**
 * Registers the Storage view entry of the open node. Only the node view knows whether drive health exists,
 * so it registers the entry itself while it is mounted.
 * @param input Node facts and the function that opens the view.
 */
export function useStorageViewPalette(input: StorageViewPaletteInput): void {
    const { nodeId, nodeName, local, folderName, available } = input
    const account = useSession().data?.user.id ?? null
    const openTarget = useLatest(input.open)
    const provider = useMemo<PaletteProvider | null>(
        () =>
            available
                ? {
                      id: `host-views:${nodeId}`,
                      account,
                      entries: [
                          hostViewEntry({ node: { id: nodeId, name: nodeName }, local, folderName }, 'storage', () =>
                              openTarget.current(),
                          ),
                      ],
                  }
                : null,
        [available, account, nodeId, nodeName, local, folderName, openTarget],
    )
    usePaletteProvider(provider)
}
