import {
    capabilityGate,
    UPDATE_CHANNEL_PATTERN,
    UPDATE_VERSION_PATTERN,
    type MonitorNode,
    type NodeCapabilityStatus,
    type SelfUpdateArgs,
    type UpdateJobOutcome,
    type UpdateJobStatus,
} from '@fullstack-starter/shared'

/** How often the status of a running update is read again. */
export const UPDATE_POLL_INTERVAL_MS = 3000

const CONTAINER_PLATFORMS: readonly string[] = ['docker', 'kubernetes']
const NOT_CONNECTED = 'The agent is not connected over the control channel.'
const CHANNEL_HELP = 'Use a channel name such as stable or beta (lowercase letters, digits and dashes).'
const VERSION_HELP = 'Use a version such as 1.2.3.'

/** Whether the update action is rendered and usable, with the reason when it is rendered but disabled. */
export type UpdateGate = { visible: boolean; enabled: boolean; reason?: string }

/** The channel and version a person typed, before validation. */
export type UpdateTargetInput = { channel: string; version: string }

/** The validated arguments of a `selfUpdate` command, or the message to show. */
export type UpdateTargetResult = { ok: true; args: SelfUpdateArgs } | { ok: false; error: string }

/** How the last update is shown. */
export type UpdateTone = 'idle' | 'pending' | 'success' | 'warning' | 'error'

/** One line summary of the last update with an optional explanation. */
export type UpdateSummary = { tone: UpdateTone; label: string; detail?: string }

const HIDDEN: UpdateGate = { visible: false, enabled: false }

/**
 * Whether a node can ever be updated from the dashboard.
 * The desktop app updates through its own updater and containers are updated by redeploying the image.
 */
export function updateEligible(node: Pick<MonitorNode, 'platform' | 'desktopApp' | 'workload'>): boolean {
    if (node.desktopApp === true || node.workload) return false
    return !CONTAINER_PLATFORMS.includes(node.platform.trim().toLowerCase())
}

/**
 * Decides how the update action looks from the capability view of a node.
 * Unlike the other controls, an agent without a current or stale capability report never shows it,
 * because only an agent that reports the `updater` capability understands the command.
 */
export function updateGate(status: NodeCapabilityStatus | undefined): UpdateGate {
    if (!status || (status.state !== 'current' && status.state !== 'stale')) return HIDDEN
    const gate = capabilityGate(status, 'updater')
    if (!gate.visible) return HIDDEN
    if (gate.enabled && !status.connected) return { visible: true, enabled: false, reason: NOT_CONNECTED }
    return gate
}

/** The gate of the update action of one node: hidden for nodes that are never updated from the dashboard. */
export function nodeUpdateGate(
    node: Pick<MonitorNode, 'platform' | 'desktopApp' | 'workload'>,
    status: NodeCapabilityStatus | undefined,
): UpdateGate {
    return updateEligible(node) ? updateGate(status) : HIDDEN
}

/** Validates the typed channel and version. Empty values are left out so the agent uses its defaults. */
export function parseUpdateTarget(input: UpdateTargetInput): UpdateTargetResult {
    const channel = input.channel.trim()
    const version = input.version.trim()
    if (channel && !UPDATE_CHANNEL_PATTERN.test(channel)) return { ok: false, error: CHANNEL_HELP }
    if (version && !UPDATE_VERSION_PATTERN.test(version)) return { ok: false, error: VERSION_HELP }
    return { ok: true, args: { ...(channel ? { channel } : {}), ...(version ? { version } : {}) } }
}

/** The body of the command that asks an agent to update. */
export function updateCommandBody(
    args: SelfUpdateArgs,
    requestId: string,
): { kind: 'selfUpdate'; args: SelfUpdateArgs; requestId: string } {
    return { kind: 'selfUpdate', args, requestId }
}

/**
 * The job shown from the moment the server accepted an update request until the next status read replaces it,
 * so the outcome of an earlier update is never shown as the outcome of the one that was just asked for.
 */
export function startedUpdateJob(commandId: string, args: SelfUpdateArgs, requestedAt: Date): UpdateJobStatus {
    return { commandId, outcome: 'pending', requestedAt: requestedAt.toISOString(), ...args }
}

/** Whether the update is still running, so its status keeps being read. */
export function updatePending(job: UpdateJobStatus | null | undefined): boolean {
    return job?.outcome === 'pending'
}

/** What an update asked for, in words. */
export function describeUpdateRequest(job: Pick<UpdateJobStatus, 'channel' | 'version'>): string {
    const release = job.version ? `version ${job.version}` : 'the latest version'
    const channel = job.channel ? `the ${job.channel} channel` : 'the default channel'
    return `Requested ${release} from ${channel}.`
}

const FALLBACK_DETAILS: Record<Exclude<UpdateJobOutcome, 'succeeded'>, string> = {
    pending: 'The agent downloads and verifies the release, restarts, and rolls back on its own if it does not start.',
    rolledBack: 'The new version did not start, so the previous version is running again.',
    failed: 'The update did not finish. The running version was left as it was.',
    unsupported: 'This host cannot be updated remotely.',
}

/** Summarizes the last update of a node, including a rollback, which is neither a success nor a plain failure. */
export function summarizeUpdate(job: UpdateJobStatus | null | undefined): UpdateSummary {
    if (!job) return { tone: 'idle', label: 'No update has been requested yet' }
    const outcome = job.outcome
    switch (outcome) {
        case 'pending':
            return { tone: 'pending', label: 'Updating', detail: FALLBACK_DETAILS.pending }
        case 'succeeded':
            return { tone: 'success', label: 'Updated' }
        case 'rolledBack':
            return {
                tone: 'warning',
                label: 'Rolled back',
                detail: job.reason ?? FALLBACK_DETAILS.rolledBack,
            }
        case 'failed':
            return { tone: 'error', label: 'Update failed', detail: job.reason ?? FALLBACK_DETAILS.failed }
        case 'unsupported':
            return {
                tone: 'warning',
                label: 'Not supported on this host',
                detail: job.reason ?? FALLBACK_DETAILS.unsupported,
            }
        default: {
            const unreachable: never = outcome
            return unreachable
        }
    }
}
