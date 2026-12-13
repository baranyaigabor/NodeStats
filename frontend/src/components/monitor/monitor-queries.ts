export const hostViews = ['overview', 'workloads', 'events', 'storage'] as const
export type HostView = (typeof hostViews)[number]
export function workspaceTreePath(fleetOpen: boolean) {
    return fleetOpen ? '/tree?summary=1' : '/tree'
}
export function historyKeyBatches(keys: string[]) {
    const batches: string[][] = []
    for (let i = 0; i < keys.length; i += 24) batches.push(keys.slice(i, i + 24))
    return batches
}
