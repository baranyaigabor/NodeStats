import type { MonitorWorkload, WorkloadOperation } from '@fullstack-starter/shared'
import type { NodeInfo } from '@/components/monitor/data'
import type { BuiltInHostView } from '@/components/monitor/monitor-queries'
import type { WorkloadBranch, WorkloadTarget } from '@/components/monitor/workload-hierarchy'
import type { NodeActionPolicy } from './palette-availability'
import type { PaletteAvailability, PaletteEntry, PaletteIconKey } from './palette-types'

const ENABLED: PaletteAvailability = { enabled: true }
const PATH_SEPARATOR = ' › '
const SUBTITLE_SEPARATOR = ' · '
const VIRTUAL_MACHINE_FOLDER_ID = 'vm'
const LEVEL_PREFIX = /^(Docker|Kubernetes) /

const OPERATION_KEYWORDS: Record<WorkloadOperation, readonly string[]> = {
    start: ['start', 'run', 'boot', 'launch', 'up'],
    stop: ['stop', 'halt', 'shutdown', 'down'],
    restart: ['restart', 'reboot', 'reload', 'bounce'],
    logs: ['logs', 'log', 'tail', 'output', 'stdout', 'stderr'],
}

const HOST_VIEW_KEYWORDS: Record<Exclude<BuiltInHostView, 'overview'>, readonly string[]> = {
    workloads: ['containers', 'docker', 'kubernetes', 'pods', 'services'],
    events: ['timeline', 'history', 'alerts', 'incidents'],
    storage: ['disk', 'drive', 'smart', 'health', 'volumes'],
}

const HOST_VIEW_TITLES: Record<Exclude<BuiltInHostView, 'overview'>, string> = {
    workloads: 'Workloads',
    events: 'Events',
    storage: 'Storage',
}

/** Wording and operations of workload actions. The UI layer injects the existing catalog so nothing is duplicated. */
export interface WorkloadActionSupport {
    /** Operations the existing action catalog offers for the workload in its current state. */
    operations(item: MonitorWorkload): readonly WorkloadOperation[]
    /** Human label of an operation, for example `Restart`. */
    label(operation: WorkloadOperation): string
}

/** Where a node lives in the workspace. Shown as the second line of its entries. */
export interface PaletteNodeScope {
    readonly node: Pick<NodeInfo, 'id' | 'name'>
    readonly local: boolean
    readonly folderName?: string
}

/** One node with everything needed to derive its entries. */
export interface PaletteNodeSource extends PaletteNodeScope {
    readonly node: NodeInfo
    /** Workload hierarchy of the node, as built for the sidebar tree. */
    readonly branches: readonly WorkloadBranch[]
    readonly policy: NodeActionPolicy
    /** Whether the Task Manager exists for this node. */
    readonly taskManager: boolean
}

/** Entry points into the existing flows of the workspace. */
export interface PaletteNavigation {
    openNode(nodeId: string): void
    openNodeView(nodeId: string, view: Exclude<BuiltInHostView, 'overview'>): void
    openWorkload(nodeId: string, item: WorkloadTarget): void
    /** Selects the workload and lets the existing controls open their own confirmation dialog. */
    runWorkloadAction(nodeId: string, item: WorkloadTarget, operation: WorkloadOperation): void
    openTaskManager(node: NodeInfo, local: boolean): void
    openFleet(): void
    connectNode(): void
}

/** Input of {@link buildWorkspaceEntries}. */
export interface PaletteWorkspaceSource {
    readonly nodes: readonly PaletteNodeSource[]
    readonly support: WorkloadActionSupport
    readonly navigation: PaletteNavigation
}

/** Input of {@link buildAppViewEntries}. */
export interface PaletteAppViewSource {
    readonly signedIn: boolean
    readonly desktop: boolean
    readonly workspaceHref: string
    navigate(href: string): void
}

/**
 * Describes where a node lives, so identical node names stay distinguishable.
 * @param scope Node and its folder.
 * @returns `This machine`, the folder name or `Ungrouped`.
 */
export function scopeLabel({ local, folderName }: Pick<PaletteNodeScope, 'local' | 'folderName'>): string {
    if (local) return 'This machine'
    return folderName ?? 'Ungrouped'
}

function joinSubtitle(...parts: (string | null | undefined)[]): string {
    return parts.filter(Boolean).join(SUBTITLE_SEPARATOR)
}

function compact(values: readonly (string | null | undefined)[]): string[] {
    return values.filter((value): value is string => Boolean(value))
}

function workloadBadge(item: WorkloadTarget): string {
    if (item.level) {
        const base = item.level.replace(LEVEL_PREFIX, '')
        return base.charAt(0).toUpperCase() + base.slice(1)
    }
    if (item.deployment) return 'Deployment'
    switch (item.kind) {
        case 'docker':
            return 'Container'
        case 'kubernetes':
            return 'Pod'
        case 'vm':
            return 'Virtual machine'
        default: {
            const unreachable: never = item.kind
            return unreachable
        }
    }
}

function actionTitle(label: string, operation: WorkloadOperation, name: string): string {
    return operation === 'logs' ? `${label} for ${name}` : `${label} ${name}`
}

function nodeEntry(source: PaletteNodeSource, navigation: PaletteNavigation): PaletteEntry {
    const { node, local } = source
    return {
        id: `node:${node.id}`,
        kind: 'node',
        title: node.name,
        subtitle: joinSubtitle(
            scopeLabel(source),
            node.hostname && node.hostname !== node.name ? node.hostname : null,
            node.osVersion || node.platform,
        ),
        keywords: compact([node.hostname, node.platform, node.osVersion, node.arch, node.workload, 'host', 'machine']),
        icon: local ? 'local-node' : 'node',
        availability: () => ENABLED,
        run: () => navigation.openNode(node.id),
    }
}

/**
 * Builds the entry that opens one host view of a node.
 * @param scope Node and its folder.
 * @param view Host view other than the overview, which the node entry already opens.
 * @param open Opens the view.
 * @returns Entry with the same id wherever it is registered, so providers can share it without duplicates.
 */
export function hostViewEntry(
    scope: PaletteNodeScope,
    view: Exclude<BuiltInHostView, 'overview'>,
    open: () => void,
): PaletteEntry {
    return {
        id: `view:${view}:${scope.node.id}`,
        kind: 'view',
        title: HOST_VIEW_TITLES[view],
        subtitle: joinSubtitle(scope.node.name, scopeLabel(scope)),
        badge: 'Host view',
        keywords: HOST_VIEW_KEYWORDS[view],
        icon: view,
        availability: () => ENABLED,
        run: open,
    }
}

function taskEntries(source: PaletteNodeSource, navigation: PaletteNavigation): PaletteEntry[] {
    if (!source.taskManager) return []
    const { node, local } = source
    const subtitle = joinSubtitle(node.name, scopeLabel(source))
    return [
        {
            id: `view:tasks:${node.id}`,
            kind: 'view',
            title: 'Task Manager',
            subtitle,
            badge: 'Host view',
            keywords: ['tasks', 'processes', 'activity monitor', 'cpu', 'memory'],
            icon: 'tasks',
            availability: () => ENABLED,
            run: () => navigation.openTaskManager(node, local),
        },
        {
            id: `action:force-quit:${node.id}`,
            kind: 'action',
            title: `Force quit a process on ${node.name}`,
            subtitle,
            keywords: ['kill', 'terminate', 'end task', 'task manager', 'process'],
            icon: 'force-quit',
            availability: () => source.policy.forceQuit(),
            run: () => navigation.openTaskManager(node, local),
        },
    ]
}

function workloadEntry(
    source: PaletteNodeSource,
    branch: WorkloadBranch,
    path: readonly string[],
    navigation: PaletteNavigation,
): PaletteEntry {
    const { item } = branch
    return {
        id: `workload:${source.node.id}:${item.id}`,
        kind: 'workload',
        title: branch.label ?? item.name,
        subtitle: joinSubtitle(source.node.name, path.join(PATH_SEPARATOR)),
        badge: workloadBadge(item),
        keywords: compact([item.name, item.kind, item.composeProject, item.composeService, workloadBadge(item)]),
        icon: 'workload',
        availability: () => ENABLED,
        run: () => navigation.openWorkload(source.node.id, item),
    }
}

function workloadActionEntries(
    source: PaletteNodeSource,
    branch: WorkloadBranch,
    path: readonly string[],
    support: WorkloadActionSupport,
    navigation: PaletteNavigation,
): PaletteEntry[] {
    const { item } = branch
    const name = branch.label ?? item.name
    return support.operations(item).map((operation) => ({
        id: `action:${operation}:${source.node.id}:${item.id}`,
        kind: 'action',
        title: actionTitle(support.label(operation), operation, name),
        subtitle: joinSubtitle(source.node.name, path.join(PATH_SEPARATOR)),
        badge: workloadBadge(item),
        keywords: [...OPERATION_KEYWORDS[operation], item.name, item.kind],
        icon: operation,
        availability: () => source.policy.workloadAction(item.kind, operation),
        run: () => navigation.runWorkloadAction(source.node.id, item, operation),
    }))
}

function walkWorkloads(
    source: PaletteNodeSource,
    branches: readonly WorkloadBranch[],
    path: readonly string[],
    support: WorkloadActionSupport,
    navigation: PaletteNavigation,
): PaletteEntry[] {
    return branches.flatMap((branch) => {
        const isFolder = branch.item.id === VIRTUAL_MACHINE_FOLDER_ID
        const own = isFolder
            ? []
            : [
                  workloadEntry(source, branch, path, navigation),
                  ...workloadActionEntries(source, branch, path, support, navigation),
              ]
        const childPath = [...path, branch.label ?? branch.item.name]
        return [...own, ...walkWorkloads(source, branch.children ?? [], childPath, support, navigation)]
    })
}

function nodeEntries(
    source: PaletteNodeSource,
    support: WorkloadActionSupport,
    navigation: PaletteNavigation,
): PaletteEntry[] {
    const { node } = source
    const views = [
        ...(source.branches.length > 0
            ? [hostViewEntry(source, 'workloads', () => navigation.openNodeView(node.id, 'workloads'))]
            : []),
        hostViewEntry(source, 'events', () => navigation.openNodeView(node.id, 'events')),
    ]
    return [
        nodeEntry(source, navigation),
        ...views,
        ...taskEntries(source, navigation),
        ...walkWorkloads(source, source.branches, [], support, navigation),
    ]
}

/**
 * Builds the catalog of the workspace: nodes, their workloads, host views and the quick actions of the
 * existing action catalog. Workloads with the same name stay distinguishable because every entry
 * carries the node and the path inside the node as its subtitle.
 * @param source Nodes of the current account and the existing flows to start.
 * @returns Entries in a stable order: workspace level first, then every node with its content.
 */
export function buildWorkspaceEntries({ nodes, support, navigation }: PaletteWorkspaceSource): PaletteEntry[] {
    const workspaceEntries: PaletteEntry[] = [
        {
            id: 'view:fleet',
            kind: 'view',
            title: 'Fleet view',
            subtitle: 'Workspace',
            keywords: ['fleet', 'overview', 'all nodes', 'summary'],
            icon: 'fleet',
            availability: () => ENABLED,
            run: () => navigation.openFleet(),
        },
        {
            id: 'action:connect-node',
            kind: 'action',
            title: 'Connect node',
            subtitle: 'Workspace',
            keywords: ['pair', 'add', 'new node', 'pairing code', 'install'],
            icon: 'connect',
            availability: () => ENABLED,
            run: () => navigation.connectNode(),
        },
    ]
    return [...workspaceEntries, ...nodes.flatMap((source) => nodeEntries(source, support, navigation))]
}

function viewEntry(
    id: string,
    title: string,
    subtitle: string,
    icon: PaletteIconKey,
    keywords: readonly string[],
    open: () => void,
): PaletteEntry {
    return { id, kind: 'view', title, subtitle, keywords, icon, availability: () => ENABLED, run: open }
}

/**
 * Builds the entries that open the application's pages. They do not depend on the loaded nodes.
 * @param source Session facts and the navigation function.
 * @returns Entries for the pages that exist for this session.
 */
export function buildAppViewEntries(source: PaletteAppViewSource): PaletteEntry[] {
    const { signedIn, desktop, workspaceHref, navigate } = source
    const entries: PaletteEntry[] = []
    if (signedIn || desktop) {
        entries.push(
            viewEntry('view:workspace', 'Workspace', 'Dashboard', 'workspace', ['dashboard', 'home', 'nodes'], () =>
                navigate(workspaceHref),
            ),
            viewEntry(
                'view:prometheus',
                'Prometheus',
                'Metrics explorer',
                'prometheus',
                ['promql', 'charts', 'query'],
                () => navigate('/prometheus'),
            ),
        )
    }
    if (signedIn) {
        entries.push(
            viewEntry(
                'view:compare',
                'Compare',
                'Nodes and workloads side by side',
                'compare',
                ['side by side', 'overlay', 'incident', 'snapshot', 'export'],
                () => navigate('/compare'),
            ),
        )
    }
    if (!desktop) {
        entries.push(
            viewEntry(
                'view:downloads',
                'Downloads',
                'Install the client',
                'download',
                ['install', 'client', 'agent'],
                () => navigate('/downloads'),
            ),
        )
    }
    entries.push(
        viewEntry(
            'view:settings',
            'Settings',
            'Desktop settings',
            'settings',
            ['preferences', 'alerts', 'notifications', 'desktop'],
            () => navigate('/desktop'),
        ),
    )
    if (signedIn) {
        entries.push(
            viewEntry('view:profile', 'Profile', 'Account', 'profile', ['account', 'password', 'sign out'], () =>
                navigate('/profile'),
            ),
        )
    }
    return entries
}
