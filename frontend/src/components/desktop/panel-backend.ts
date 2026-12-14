import type { MonitorTasks, WorkloadActions } from '@fullstack-starter/shared'
import { monitor, type Sample } from '@/components/monitor/data'
import { desktopPlatform } from '@/lib/native/desktop'
import type { PanelNodeBackend, PanelNodeRef } from './panel-node-details'

type Platform = NonNullable<ReturnType<typeof desktopPlatform>>

const nodePath = (node: PanelNodeRef) => '/nodes/' + encodeURIComponent(node.id)

/**
 * Connects the quick panel details to the endpoints of the Task Manager and the workload controls. This machine is
 * served by the desktop shell, every other node by the NodeStats API with the session of the workspace window.
 *
 * @param platform The desktop bridge of the workspace window.
 * @returns The transport used to read and act on a node.
 */
export function createPanelBackend(platform: Platform): PanelNodeBackend {
    return {
        async sample(node, signal) {
            if (node.local) {
                const snapshot = await platform.localSnapshot()
                return snapshot.status === 'collecting' ? snapshot.sample : null
            }
            return monitor<Sample>(nodePath(node) + '/live', 'GET', undefined, signal)
        },
        tasks(node, signal) {
            return node.local
                ? platform.localTasks()
                : monitor<MonitorTasks>(nodePath(node) + '/tasks', 'GET', undefined, signal)
        },
        async workloadActions(node, target, signal) {
            if (node.local) return (await platform.localWorkloadActions?.(target)) ?? null
            const query = new URLSearchParams({ target })
            return monitor<WorkloadActions>(nodePath(node) + '/workload-actions?' + query, 'GET', undefined, signal)
        },
        async forceQuit(node, pid, started) {
            if (node.local) await platform.forceQuitLocalTask(pid, started)
            else await monitor(nodePath(node) + '/tasks/force-quit', 'POST', { pid, started })
        },
        async restart(node, target) {
            if (node.local) {
                if (!platform.localWorkloadActions) throw new Error('Workload controls are unavailable.')
                await platform.localWorkloadActions(target, 'restart')
            } else await monitor(nodePath(node) + '/workload-actions', 'POST', { target, operation: 'restart' })
        },
    }
}
