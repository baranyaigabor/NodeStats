import {
    monitorWorkloads,
    type MonitorTasks,
    type MonitorTaskProcess,
    type MonitorWorkload,
    type WorkloadActions,
    type WorkloadOperation,
} from '@fullstack-starter/shared'
import {
    detailProcessLimit,
    detailWorkloadLimit,
    type DetailNotice,
    type DetailProcess,
    type PanelDetails,
} from '@fullstack-starter/shared/workspace-panel'
import { online, type Sample } from '@/components/monitor/data'
import { workloadOperations } from '@/components/monitor/NodeContextMenu'
import type { TrayNode } from '@/lib/native/desktop'
import { extraReadings, observableWorkloads } from './panel-data'

const messages = {
    offline: 'No live data while this node is offline.',
    waiting: 'Waiting for the first report from this node.',
    localStopped: 'Local collection is not running.',
    noTasks: 'The Task Manager is not available for this node.',
    tasksFailed: 'Could not load processes.',
    stale: 'Readings are stale.',
    workloadsLoadFailed: 'Could not load workloads.',
    loginRequired: 'Log in to use this feature.',
    localWorkloads: 'Enable workload controls in Settings → This machine.',
    workloadsUnavailable: 'Workload controls are unavailable for this target on the paired host.',
    workloadsFailed: 'Could not check workload controls.',
    processGone: 'That process is no longer running.',
    inProgress: 'Another action is in progress.',
    workloadGone: 'That workload is no longer available.',
    notRestartable: 'This workload cannot be restarted from here.',
    quitSent: 'Force quit request sent.',
    restartSent: 'Restart request sent.',
} as const

/** The node a request is about. */
export type PanelNodeRef = { id: string; local: boolean; refreshIntervalMs?: number | null }

/** What the signed-in user is allowed to do from the quick panel, mirroring the Task Manager and workload controls. */
export type PanelPolicy = { signedIn: boolean; workloadControl: boolean }

/** Transport behind the quick panel details. The same endpoints as the Task Manager and the workload controls. */
export interface PanelNodeBackend {
    sample(node: PanelNodeRef, signal?: AbortSignal): Promise<Sample | null>
    tasks(node: PanelNodeRef, signal?: AbortSignal): Promise<MonitorTasks>
    workloadActions(node: PanelNodeRef, target: string, signal?: AbortSignal): Promise<WorkloadActions | null>
    forceQuit(node: PanelNodeRef, pid: number, started: string): Promise<void>
    restart(node: PanelNodeRef, target: string): Promise<void>
}

const busyJob = (job: { status: string } | null | undefined) => job?.status === 'queued' || job?.status === 'sent'

function toDetailProcess({ pid, started, name, cpu, memory, canQuit }: MonitorTaskProcess): DetailProcess {
    return { pid, started, name, cpu, memory, canQuit }
}

function topProcesses(processes: readonly MonitorTaskProcess[], key: 'cpu' | 'memory') {
    return [...processes]
        .sort((a, b) => b[key] - a[key])
        .slice(0, detailProcessLimit)
        .map(toDetailProcess)
}

function offlineDetails(node: TrayNode, local: boolean): PanelDetails {
    const message = node.status === 'Offline' ? messages.offline : local ? messages.localStopped : messages.waiting
    return { nodeId: node.id, status: 'offline', message }
}

async function loadProcesses(node: TrayNode, ref: PanelNodeRef, backend: PanelNodeBackend, signal: AbortSignal) {
    const empty = { byCpu: [], byMemory: [] }
    if (node.taskManager !== true) return { processes: { ...empty, reason: messages.noTasks }, busy: false }
    try {
        const tasks = await backend.tasks(ref, signal)
        if (!tasks.available) return { processes: { ...empty, reason: messages.noTasks }, busy: false }
        return {
            processes: {
                byCpu: topProcesses(tasks.processes, 'cpu'),
                byMemory: topProcesses(tasks.processes, 'memory'),
            },
            busy: busyJob(tasks.job),
        }
    } catch {
        return { processes: { ...empty, reason: messages.tasksFailed }, busy: false }
    }
}

function workloadGate(policy: PanelPolicy, local: boolean): string {
    if (!policy.signedIn) return messages.loginRequired
    if (policy.workloadControl) return ''
    return local ? messages.localWorkloads : messages.loginRequired
}

async function workloadAvailability(
    ref: PanelNodeRef,
    target: string | undefined,
    backend: PanelNodeBackend,
    signal: AbortSignal,
) {
    if (!target) return { reason: '', busy: false }
    try {
        const state = await backend.workloadActions(ref, target, signal)
        if (!state?.available) return { reason: messages.workloadsUnavailable, busy: false }
        return { reason: '', busy: busyJob(state.job) }
    } catch {
        return { reason: messages.workloadsFailed, busy: false }
    }
}

const withoutWorkloads = (reason: string): NonNullable<PanelDetails['workloads']> => ({
    total: 0,
    running: 0,
    failed: [],
    reason,
})

async function describeWorkloads(
    sample: Sample,
    ref: PanelNodeRef,
    policy: PanelPolicy,
    backend: PanelNodeBackend,
    signal: AbortSignal,
): Promise<{ workloads: NonNullable<PanelDetails['workloads']>; busy: boolean }> {
    const items = observableWorkloads(monitorWorkloads(sample.metrics)) ?? []
    const stopped = items.filter((item) => !item.running && item.kind !== 'vm')
    const failed = stopped.slice(0, detailWorkloadLimit).map((item) => ({
        id: item.id,
        name: item.name,
        canRestart: workloadOperations(item, true).includes('restart'),
    }))
    const gate = workloadGate(policy, ref.local)
    const availability =
        gate || failed.length === 0
            ? { reason: '', busy: false }
            : await workloadAvailability(ref, failed.find(({ canRestart }) => canRestart)?.id, backend, signal)
    return {
        workloads: {
            total: items.length,
            running: items.filter((item) => item.running).length,
            failed,
            ...(gate || availability.reason ? { reason: gate || availability.reason } : {}),
        },
        busy: availability.busy,
    }
}

/**
 * Reads what an opened quick panel card shows: the top processes, the workload state, temperature and network rates.
 * Offline nodes are answered without any request.
 *
 * @param input Node, permissions and transport.
 * @param input.node The tray entry of the node.
 * @param input.ref Identity of the node for the transport.
 * @param input.policy What the user may do.
 * @param input.backend Transport to the node data.
 * @param input.signal Aborts the requests.
 * @returns The details to publish to the panel.
 */
export async function loadNodeDetails({
    node,
    ref,
    policy,
    backend,
    signal,
}: {
    node: TrayNode
    ref: PanelNodeRef
    policy: PanelPolicy
    backend: PanelNodeBackend
    signal: AbortSignal
}): Promise<PanelDetails> {
    if (node.status !== 'Live') return offlineDetails(node, ref.local)
    const [sample, tasks] = await Promise.all([
        backend.sample(ref, signal).catch(() => null),
        loadProcesses(node, ref, backend, signal),
    ])
    const fresh = sample && online(sample.at, sample.refreshIntervalMs ?? ref.refreshIntervalMs) ? sample : null
    const readings = fresh ? extraReadings(fresh.metrics) : undefined
    const workloads = fresh
        ? await describeWorkloads(fresh, ref, policy, backend, signal)
        : { workloads: withoutWorkloads(sample ? messages.stale : messages.workloadsLoadFailed), busy: false }
    return {
        nodeId: node.id,
        status: 'ready',
        processes: tasks.processes,
        workloads: workloads.workloads,
        temperature: readings?.temperature?.value ?? null,
        download: readings?.download?.value ?? null,
        upload: readings?.upload?.value ?? null,
        busy: tasks.busy || workloads.busy,
    }
}

/**
 * Force quits one process after checking again that it is still listed and may be quit.
 *
 * @param input Target process, node, permissions and transport.
 * @returns The outcome shown in the card.
 * @throws When the process is gone, cannot be quit, or another action is running.
 */
export async function forceQuitProcess({
    ref,
    node,
    pid,
    started,
    backend,
    policy,
}: {
    ref: PanelNodeRef
    node: TrayNode
    pid: number
    started: string
    backend: PanelNodeBackend
    policy: PanelPolicy
}): Promise<DetailNotice> {
    if (node.status !== 'Live' || node.taskManager !== true) throw new Error(messages.noTasks)
    if (!ref.local && !policy.signedIn) throw new Error(messages.loginRequired)
    const tasks = await backend.tasks(ref)
    if (!tasks.available) throw new Error(messages.noTasks)
    if (busyJob(tasks.job)) throw new Error(messages.inProgress)
    const process = tasks.processes.find((item) => item.pid === pid && item.started === started)
    if (!process) throw new Error(messages.processGone)
    if (!process.canQuit) throw new Error('This process cannot be force quit.')
    await backend.forceQuit(ref, pid, started)
    return { tone: 'info', text: messages.quitSent }
}

/**
 * Restarts one workload after checking again that it is known, restartable and that workload controls are ready.
 *
 * @param input Target workload, node, permissions and transport.
 * @returns The outcome shown in the card.
 * @throws When the workload is gone, cannot be restarted, or controls are unavailable or busy.
 */
export async function restartWorkload({
    ref,
    node,
    target,
    backend,
    policy,
}: {
    ref: PanelNodeRef
    node: TrayNode
    target: string
    backend: PanelNodeBackend
    policy: PanelPolicy
}): Promise<DetailNotice> {
    if (node.status !== 'Live') throw new Error(messages.offline)
    const gate = workloadGate(policy, ref.local)
    if (gate) throw new Error(gate)
    const sample = await backend.sample(ref)
    const item: MonitorWorkload | undefined = sample
        ? observableWorkloads(monitorWorkloads(sample.metrics))?.find((workload) => workload.id === target)
        : undefined
    if (!item) throw new Error(messages.workloadGone)
    const operation: WorkloadOperation = 'restart'
    if (!workloadOperations(item, true).includes(operation)) throw new Error(messages.notRestartable)
    const state = await backend.workloadActions(ref, target)
    if (!state?.available) throw new Error(messages.workloadsUnavailable)
    if (busyJob(state.job)) throw new Error(messages.inProgress)
    await backend.restart(ref, target)
    return { tone: 'info', text: messages.restartSent }
}
