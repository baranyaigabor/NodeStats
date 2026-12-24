import {
    BENCHMARK_LEASE_GRACE_MS,
    BENCHMARK_RUN_BUDGET_MS,
    CLEANUP_EXECUTION_TIMEOUT_MS,
    benchmarkBudgetMs,
    CONTROL_HEARTBEAT_INTERVAL_MS,
    CONTROL_HEARTBEAT_TIMEOUT_FACTOR,
    MONITOR_REFRESH_DEFAULT_MS,
    type ControlCommandRequest,
    type SupportedCommandKind,
} from '@fullstack-starter/shared'

/** Shortest time a queued command stays deliverable. */
export const COMMAND_MIN_TTL_MS = 10_000

/** Number of telemetry intervals a queued command waits for the agent, as in the HTTP ingest path. */
export const COMMAND_TTL_CADENCE_FACTOR = 2

/** Extra time added to the telemetry based command lifetime and freshness windows. */
export const COMMAND_TTL_GRACE_MS = 6_000

/** Shortest age after which a Task Manager or workload report no longer counts as fresh. */
export const REPORT_FRESHNESS_MIN_MS = 12_000

/** Execution budget per command kind after delivery, after which the outcome is reported as unknown. */
export const COMMAND_EXECUTION_TIMEOUT_MS: Record<SupportedCommandKind, number> = {
    processForceQuit: 30_000,
    processAction: 30_000,
    processDetails: 15_000,
    workloadAction: 60_000,
    workloadLogs: 30_000,
    selfUpdate: 900_000,
    runBenchmark: BENCHMARK_RUN_BUDGET_MS + BENCHMARK_LEASE_GRACE_MS,
    cancelBenchmark: 15_000,
    cleanup: CLEANUP_EXECUTION_TIMEOUT_MS,
    startupItemAction: 30_000,
}

/**
 * Time an agent gets for one command after delivery. A benchmark gets the budget of its mode, which for a stress
 * or stability run is the load phase plus the cool-down and the slack.
 */
export function executionTimeoutMs(request: ControlCommandRequest): number {
    if (request.kind === 'runBenchmark') {
        return benchmarkBudgetMs(request.args) + BENCHMARK_LEASE_GRACE_MS
    }
    return COMMAND_EXECUTION_TIMEOUT_MS[request.kind]
}

/** How long finished commands stay available before they are purged. */
export const COMMAND_RETENTION_MS = 7 * 24 * 3_600_000

/** Rows removed per purge statement. */
export const COMMAND_PURGE_BATCH = 1_000

/** Largest number of queued or running commands per node. */
export const MAX_ACTIVE_COMMANDS_PER_NODE = 8

/** Age after which the HTTP ingest path may take over a queued command although a socket is connected. */
export const HTTP_FALLBACK_AFTER_MS = 2_500

/** Age of the presence stamp after which a node no longer counts as connected over the control channel. */
export const PRESENCE_TTL_MS = CONTROL_HEARTBEAT_INTERVAL_MS * CONTROL_HEARTBEAT_TIMEOUT_FACTOR

/** Cadence of the dispatch and expiry sweep. */
export const DISPATCH_SWEEP_INTERVAL_MS = 1_000

/** Cadence of presence refresh and credential revalidation of live connections. */
export const MAINTENANCE_INTERVAL_MS = CONTROL_HEARTBEAT_INTERVAL_MS

/** Cadence of the purge of finished commands. */
export const PURGE_INTERVAL_MS = 600_000

/** Rows examined per expiry sweep. */
export const SWEEP_BATCH = 200

/** Largest number of simultaneous control connections per process. */
export const MAX_CONTROL_CONNECTIONS = 2_000

/** Largest number of upgrade requests that may wait for authentication at the same time. */
export const MAX_PENDING_HANDSHAKES = 100

/** Time an accepted socket has to send `hello`. */
export const HELLO_TIMEOUT_MS = 10_000

/** Malformed messages tolerated per connection before it is closed. */
export const MAX_PROTOCOL_VIOLATIONS = 3

/** Inbound message token bucket: burst size. */
export const INBOUND_BURST_MESSAGES = 60

/** Inbound message token bucket: sustained messages per second. */
export const INBOUND_MESSAGES_PER_SECOND = 20

/** Unprocessed inbound messages tolerated per connection. */
export const MAX_PENDING_INBOUND_MESSAGES = 64

/** Unsent outbound bytes after which a connection counts as backpressured. */
export const OUTBOUND_BUFFER_LIMIT_BYTES = 256 * 1024

/** Longest detail text echoed back in a protocol error. */
export const MAX_ERROR_DETAIL_CHARS = 200

/** Largest number of connection attempts per credential within one attempt window. */
export const MAX_ATTEMPTS_PER_WINDOW = 20

/** Length of the connection attempt window. */
export const ATTEMPT_WINDOW_MS = 10_000

/** Largest number of credentials tracked by the attempt limiter. */
export const MAX_TRACKED_CREDENTIALS = 10_000

/** Retry-After value sent when the server refuses new control connections. */
export const CONNECTION_RETRY_AFTER_SECONDS = 5

/** How long a graceful shutdown waits for agents to complete the close handshake before sockets are terminated. */
export const SHUTDOWN_GRACE_MS = 2_000

/** Telemetry interval assumed for nodes without a configured refresh interval. */
export const DEFAULT_REFRESH_INTERVAL_MS = MONITOR_REFRESH_DEFAULT_MS

/** Lifetime of a queued command, derived from the node telemetry cadence like the HTTP ingest path. */
export function commandTtlMs(refreshIntervalMs?: number | null): number {
    return Math.max(
        COMMAND_MIN_TTL_MS,
        (refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS) * COMMAND_TTL_CADENCE_FACTOR + COMMAND_TTL_GRACE_MS,
    )
}

/** Age within which a Task Manager or workload report counts as fresh. */
export function reportFreshnessMs(refreshIntervalMs?: number | null): number {
    return Math.max(
        REPORT_FRESHNESS_MIN_MS,
        (refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS) * COMMAND_TTL_CADENCE_FACTOR + COMMAND_TTL_GRACE_MS,
    )
}
