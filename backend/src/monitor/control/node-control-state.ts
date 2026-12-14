import {
    AgentCapabilitiesSchema,
    GATED_CAPABILITIES,
    MonitorTaskPlatformSchema,
    capabilitiesStale,
    capabilityDenial,
    type AgentCapabilities,
    type CapabilityDenialReason,
    type EffectiveCapabilities,
    type GatedCapability,
    type MonitorMetric,
    type MonitorTasks,
    type NodeCapabilityStatus,
} from '@fullstack-starter/shared'
import { PRESENCE_TTL_MS, reportFreshnessMs } from './control.constants.js'

/**
 * Observation state kept per node by the HTTP ingest: the last process snapshot, the workload control marker and
 * whether the sample came from the NodeStats desktop app.
 */
export type TaskState = {
    at: number
    processes: MonitorTasks['processes']
    desktopApp?: boolean
    control?: { at: number }
}

/** Columns of `monitor_node` that decide which commands a node accepts. */
export type NodeControlRow = {
    id: string
    user_id: string
    platform: string
    workload: string | null
    task_state: TaskState | null
    metrics: MonitorMetric[]
    refresh_interval_ms: number | null
    last_seen: Date | null
    capabilities: unknown
    capabilities_seen_at: Date | null
    control_seen_at: Date | null
}

/** Derived facts about one node at one instant. */
export type NodeControlState = {
    capabilities: AgentCapabilities | null
    capabilitiesSeenAt: number | null
    connected: boolean
    taskSnapshotFresh: boolean
    workloadControlFresh: boolean
    lastSeenFresh: boolean
}

/** Capabilities that older agents expose implicitly through their Task Manager and workload reports. */
const LEGACY_PROCESS_CAPABILITIES: readonly GatedCapability[] = ['processKill']
const LEGACY_WORKLOAD_CAPABILITIES: readonly GatedCapability[] = ['dockerControl', 'kubernetesControl', 'logRead']

/** True for hosts whose agent can run Task Manager and workload commands: native hosts, not workload inventories. */
export const tasksSupported = (node: { platform: string; workload: string | null }): boolean =>
    !node.workload && MonitorTaskPlatformSchema.safeParse(node.platform).success

/** Parses a stored capability report. A record that no longer matches the schema counts as no report. */
export function parseStoredCapabilities(raw: unknown): AgentCapabilities | null {
    if (raw === null || raw === undefined) return null
    const parsed = AgentCapabilitiesSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
}

/** Derives the freshness and connection facts of a node from its stored row. */
export function buildNodeControlState(
    row: Pick<
        NodeControlRow,
        'task_state' | 'refresh_interval_ms' | 'last_seen' | 'capabilities' | 'capabilities_seen_at' | 'control_seen_at'
    >,
    now: number,
): NodeControlState {
    const window = reportFreshnessMs(row.refresh_interval_ms)
    const taskState = row.task_state
    return {
        capabilities: parseStoredCapabilities(row.capabilities),
        capabilitiesSeenAt: row.capabilities_seen_at ? row.capabilities_seen_at.getTime() : null,
        connected: row.control_seen_at ? now - row.control_seen_at.getTime() <= PRESENCE_TTL_MS : false,
        taskSnapshotFresh: Boolean(taskState && now - taskState.at < window),
        workloadControlFresh: Boolean(taskState?.control && now - taskState.control.at < window),
        lastSeenFresh: row.last_seen ? now - row.last_seen.getTime() < window : false,
    }
}

function everyCapability(
    decide: (capability: GatedCapability) => CapabilityDenialReason | undefined,
): Pick<NodeCapabilityStatus, 'effective' | 'reasons'> {
    const effective = {} as EffectiveCapabilities
    const reasons: NodeCapabilityStatus['reasons'] = {}
    for (const capability of GATED_CAPABILITIES) {
        const reason = decide(capability)
        effective[capability] = reason === undefined
        if (reason !== undefined) reasons[capability] = reason
    }
    return { effective, reasons }
}

function legacyDenial(state: NodeControlState, capability: GatedCapability): CapabilityDenialReason | undefined {
    if (LEGACY_PROCESS_CAPABILITIES.includes(capability)) return state.taskSnapshotFresh ? undefined : 'unknown'
    if (LEGACY_WORKLOAD_CAPABILITIES.includes(capability)) return state.workloadControlFresh ? undefined : 'unknown'
    return 'notSupported'
}

/**
 * Builds the capability view of a node for the UI and for command gating.
 * Agents without a report keep today's behavior (`legacy`), a report older than the stale window blocks everything.
 */
export function nodeCapabilityStatus(state: NodeControlState, now: number): NodeCapabilityStatus {
    const { capabilities } = state
    if (!capabilities) {
        const legacy = state.taskSnapshotFresh || state.workloadControlFresh
        return {
            state: legacy ? 'legacy' : 'unknown',
            connected: state.connected,
            ...everyCapability((capability) => (legacy ? legacyDenial(state, capability) : 'unknown')),
        }
    }
    const stale = state.capabilitiesSeenAt === null || capabilitiesStale(state.capabilitiesSeenAt, now)
    return {
        state: stale ? 'stale' : 'current',
        connected: state.connected,
        readOnly: capabilities.readOnly,
        agentVersion: capabilities.agentVersion,
        reportedAt: capabilities.reportedAt,
        ...everyCapability((capability) => (stale ? 'stale' : capabilityDenial(capabilities, capability))),
    }
}

/** Raw capability columns that the node tree query selects next to the regular node columns. */
export type TreeControlColumns = {
    capabilityReport: unknown
    capabilitiesSeenAt: string | null
    controlSeenAt: string | null
    refreshIntervalMs: number | null
    lastSeen: string | null
}

const toDate = (value: string | null): Date | null => (value ? new Date(value) : null)

/**
 * Replaces the raw capability columns of a tree node with the public capability view. Nodes that never
 * reported capabilities get no field, so old agents look exactly as before.
 */
export function exposeCapabilities<T extends TreeControlColumns>(
    node: T,
    now: number,
): Omit<T, 'capabilityReport' | 'capabilitiesSeenAt' | 'controlSeenAt'> & { capabilities?: NodeCapabilityStatus } {
    const { capabilityReport, capabilitiesSeenAt, controlSeenAt, ...rest } = node
    if (parseStoredCapabilities(capabilityReport) === null) return rest
    const state = buildNodeControlState(
        {
            task_state: null,
            refresh_interval_ms: node.refreshIntervalMs,
            last_seen: toDate(node.lastSeen),
            capabilities: capabilityReport,
            capabilities_seen_at: toDate(capabilitiesSeenAt),
            control_seen_at: toDate(controlSeenAt),
        },
        now,
    )
    return { ...rest, capabilities: nodeCapabilityStatus(state, now) }
}
