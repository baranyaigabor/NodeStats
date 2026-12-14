/**
 * Selection model of a comparison: which nodes and workloads are chosen and how they are matched to the
 * inventory of the signed-in account. Only items that exist in that inventory are ever requested.
 * @module
 */
import {
    COMPARE_MAX_TARGETS,
    type MonitorNode,
    type MonitorWorkload,
    type SnapshotTarget,
} from '@fullstack-starter/shared'
import { targetId, type CompareTarget } from './compare-link'

/** A target matched to the account inventory, with the names needed for labels and manifests. */
export type ResolvedTarget = SnapshotTarget

/** Result of matching a link to the inventory. */
export interface TargetResolution {
    readonly resolved: readonly ResolvedTarget[]
    /** Targets of the link that this account cannot see. They are reported, never requested. */
    readonly unavailable: readonly CompareTarget[]
}

/** Result of toggling one target. */
export interface ToggleResult {
    readonly targets: readonly CompareTarget[]
    /** `true` when the target was not added because the comparison is full. */
    readonly full: boolean
}

/**
 * Names a workload the way the workspace shows it: Compose workloads carry their project.
 * @param workload Workload reported by a node.
 */
export function workloadDisplayName(
    workload: Pick<MonitorWorkload, 'name' | 'composeProject' | 'composeService'>,
): string {
    return workload.composeProject && workload.composeService
        ? `${workload.composeProject} / ${workload.composeService}`
        : workload.name
}

/**
 * Tells whether a target is part of the selection.
 * @param targets Current selection.
 * @param target Target to look for.
 */
export function isSelected(targets: readonly CompareTarget[], target: CompareTarget): boolean {
    const id = targetId(target)
    return targets.some((candidate) => targetId(candidate) === id)
}

/**
 * Adds a target, or removes it when it is already selected. A full comparison rejects additions.
 * @param targets Current selection.
 * @param target Target to toggle.
 */
export function toggleTarget(targets: readonly CompareTarget[], target: CompareTarget): ToggleResult {
    if (isSelected(targets, target)) {
        const id = targetId(target)
        return { targets: targets.filter((candidate) => targetId(candidate) !== id), full: false }
    }
    if (targets.length >= COMPARE_MAX_TARGETS) return { targets, full: true }
    return { targets: [...targets, { ...target }], full: false }
}

function resolveTarget(target: CompareTarget, nodes: ReadonlyMap<string, MonitorNode>): ResolvedTarget | null {
    const node = nodes.get(target.nodeId)
    if (!node) return null
    if (!target.workloadId) {
        return { id: targetId(target), kind: 'node', name: node.name, nodeId: node.id, nodeName: node.name }
    }
    const workload = node.workloads?.find(({ id }) => id === target.workloadId)
    if (!workload) return null
    return {
        id: targetId(target),
        kind: 'workload',
        name: workloadDisplayName(workload),
        nodeId: node.id,
        nodeName: node.name,
        workloadId: workload.id,
    }
}

/**
 * Matches the selection of a link to the inventory of the signed-in account. Items the account does not own
 * end up in `unavailable`, which keeps their identifiers out of every request.
 * @param targets Selection read from the link.
 * @param inventory Nodes of the signed-in account.
 */
export function resolveTargets(targets: readonly CompareTarget[], inventory: readonly MonitorNode[]): TargetResolution {
    const nodes = new Map(inventory.map((node) => [node.id, node]))
    const resolved: ResolvedTarget[] = []
    const unavailable: CompareTarget[] = []
    for (const target of targets) {
        const match = resolveTarget(target, nodes)
        if (match) resolved.push(match)
        else unavailable.push(target)
    }
    return { resolved, unavailable }
}
