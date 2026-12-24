/**
 * View model of the agent settings page: which keys each group shows, which ones are pinned elsewhere, what a
 * change looks like as a patch and when a stored change counts as taken over by the agent. It holds no list of
 * valid values, the collector reports those with every read.
 * @module
 */
import { AgentCapabilitiesSchema } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { sectionsFromLocalSnapshot } from '@/lib/monitor/sections/section-local'
import { CAPABILITIES_SECTION } from '@/lib/monitor/sections/local-capability-view'
import { sectionByName } from '@/lib/monitor/sections/section-resource'
import {
    AGENT_SETTINGS_ANCHOR_PREFIX,
    AGENT_SETTINGS_GROUPS,
    agentSettingsAnchor,
    type AgentSettingsApplied,
    type AgentSettingsFieldError,
    type AgentSettingsGroupId,
    type AgentSettingsKey,
    type AgentSettingsPatch,
    type AgentSettingsSource,
    type AgentSettingsState,
    type UptimeCheck,
    type UptimeLimits,
} from '@/lib/native/agent-settings'

/** How long a change that does not alter the policy revision is shown as being applied: three reload rounds of the agent. */
export const APPLY_SETTLE_MS = 6_000

/** How long the page waits for the agent to report the new policy revision before it says so. */
export const APPLY_CONFIRM_TIMEOUT_MS = 20_000

/** One key a group shows. */
export interface SettingField {
    readonly key: string
    readonly label: string
    readonly hint?: string
    /** Shown while the key is on, for a switch whose effect leaves the computer or changes it. */
    readonly warning?: string
}

/** One group of the page. */
export interface SettingGroup {
    readonly id: AgentSettingsGroupId
    readonly title: string
    readonly summary: string
    /** Groups that are collapsed until opened. */
    readonly advanced: boolean
    readonly fields: readonly SettingField[]
}

/** The groups of the plan, in display order. */
export const SETTING_GROUPS: readonly SettingGroup[] = [
    {
        id: 'network',
        title: 'Network and VPN',
        summary: 'Readings of the network of this computer. They are off until you switch them on.',
        advanced: false,
        fields: [
            { key: 'allow_network_inventory', label: 'Listening ports' },
            { key: 'allow_vpn_inventory', label: 'VPN and mesh inventory' },
            { key: 'vpn.wireguard', label: 'Read WireGuard interfaces' },
            { key: 'vpn.tailscale', label: 'Read Tailscale status' },
            {
                key: 'vpn.tailscale_ping',
                label: 'Measure Tailscale latency',
                warning: 'Sends a ping to every peer of your tailnet.',
            },
            { key: 'vpn.tailscale_ping_interval_secs', label: 'Latency measurement interval' },
            {
                key: 'allow_traffic_summary',
                label: 'Observed connections in the Service Map',
                hint: 'On macOS containers run in a virtual machine, so their connections cannot be attributed to them.',
            },
        ],
    },
    {
        id: 'audit',
        title: 'Audit',
        summary: 'Sign-in and privilege events of this computer.',
        advanced: false,
        fields: [
            { key: 'allow_audit_events', label: 'Audit events' },
            {
                key: 'audit.include_sources',
                label: 'Include user names and addresses',
                warning: 'User names and IP addresses of failed sign-ins leave this computer with the events.',
            },
        ],
    },
    {
        id: 'uptime',
        title: 'Uptime checks',
        summary: 'Web addresses and TCP ports this computer probes on a schedule.',
        advanced: false,
        fields: [{ key: 'uptime.check', label: 'Checks' }],
    },
    {
        id: 'image-freshness',
        title: 'Image freshness',
        summary: 'Compares the container images that run here with their registry.',
        advanced: false,
        fields: [
            {
                key: 'registry_check.enabled',
                label: 'Ask container registries',
                warning: 'Sends requests to container registries on the internet.',
            },
            { key: 'registry_check.interval_secs', label: 'Check interval' },
        ],
    },
    {
        id: 'ups',
        title: 'UPS',
        summary: 'Reads a UPS through a Network UPS Tools (NUT) server.',
        advanced: false,
        fields: [
            { key: 'nut.host', label: 'NUT server' },
            { key: 'nut.port', label: 'Port' },
            { key: 'nut.ups', label: 'UPS name' },
        ],
    },
    {
        id: 'storage',
        title: 'Storage',
        summary: 'Disk health readings.',
        advanced: false,
        fields: [{ key: 'enable_smart', label: 'SMART disk health' }],
    },
    {
        id: 'backlog',
        title: 'Outage backlog',
        summary: 'Buffers readings on disk while the server or network is unreachable and uploads them afterwards.',
        advanced: false,
        fields: [
            {
                key: 'backlog.enabled',
                label: 'Buffer readings during outages',
                hint: 'Stores at most one sample every 10 seconds for up to 24 hours.',
            },
            { key: 'backlog.max_mb', label: 'Maximum backlog size' },
        ],
    },
    {
        id: 'sampling',
        title: 'Sampling',
        summary: 'How often the agent reads the slower sections. The agent keeps each value inside its limits.',
        advanced: true,
        fields: [
            { key: 'medium_interval_secs', label: 'Medium interval' },
            { key: 'slow_interval_secs', label: 'Slow interval' },
        ],
    },
    {
        id: 'control',
        title: 'Control',
        summary: 'Actions that change this computer. Switching one on asks for a confirmation from the system.',
        advanced: true,
        fields: [
            { key: 'allow_cleanup', label: 'Clean up unused Docker data' },
            { key: 'allow_service_control', label: 'Manage startup items and services' },
            { key: 'allow_benchmark', label: 'Run the benchmark' },
            { key: 'allow_stress', label: 'Run stress and stability tests' },
            { key: 'allow_docker_control', label: 'Start, stop and restart Docker containers' },
            { key: 'allow_k8s_control', label: 'Restart Kubernetes workloads' },
            { key: 'allow_process_kill', label: 'Force quit processes' },
            { key: 'allow_log_read', label: 'Read workload logs' },
            { key: 'control_enabled', label: 'Accept commands from your NodeStats account' },
            {
                key: 'read_only',
                label: 'Read-only mode',
                hint: 'Withdraws every action above while it is on.',
            },
        ],
    },
    {
        id: 'management',
        title: 'Task and workload management',
        summary: 'These two switches are set with the checkboxes above and shown here with their source.',
        advanced: true,
        fields: [
            { key: 'allow_task_management', label: 'Task management' },
            { key: 'allow_workload_management', label: 'Workload management' },
        ],
    },
]

/**
 * Finds the description of one key in a state.
 * @param state Settings of the agent.
 * @param key Key in file spelling.
 */
export function entryOf(state: AgentSettingsState, key: string): AgentSettingsKey | undefined {
    return state.keys.find((entry) => entry.key === key)
}

/**
 * Whether the person can change the key here.
 * @param entry Description of the key.
 */
export function isEditable(entry: AgentSettingsKey): boolean {
    return entry.editable && !entry.locked
}

/**
 * Says where a pinned key has to be changed instead, or nothing for a key that this page owns.
 * @param entry Description of the key.
 */
export function lockedNotice(entry: AgentSettingsKey): string | undefined {
    if (!entry.locked) return undefined
    const source: AgentSettingsSource = entry.source
    switch (source) {
        case 'file':
            return 'Pinned in config.toml. Edit it there.'
        case 'env':
            return 'Pinned by an environment variable of the agent.'
        case 'flag':
            return 'Pinned by a command line switch of the agent.'
        case 'default':
        case 'overlay':
            return undefined
        default: {
            const unreachable: never = source
            return unreachable
        }
    }
}

/**
 * Names the source of an effective value.
 * @param source Layer the value comes from.
 */
export function sourceLabel(source: AgentSettingsSource): string {
    switch (source) {
        case 'default':
            return 'default'
        case 'overlay':
            return 'set in this app'
        case 'file':
            return 'config.toml'
        case 'env':
            return 'environment'
        case 'flag':
            return 'command line'
        default: {
            const unreachable: never = source
            return unreachable
        }
    }
}

/**
 * Builds the merge patch that sets one key.
 * @param key Key in file spelling, with at most one `table.` prefix.
 * @param value New value, or `null` to remove the key so the lower layers apply again.
 */
export function patchFor(key: string, value: unknown): AgentSettingsPatch {
    const [table, field, ...rest] = key.split('.')
    if (field === undefined || rest.length > 0) return { [key]: value }
    return { [table]: { [field]: value } }
}

/** What the person typed for the UPS connection. */
export interface NutDraft {
    readonly host: string
    readonly port: string
    readonly ups: string
}

/**
 * Reads the UPS connection of a state into text for the form.
 * @param state Settings of the agent.
 */
export function nutDraftOf(state: AgentSettingsState): NutDraft {
    const text = (key: string) => {
        const value = entryOf(state, key)?.effective
        return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
    }
    return { host: text('nut.host'), port: text('nut.port'), ups: text('nut.ups') }
}

/**
 * Builds the patch for the UPS connection. The agent takes the table as a whole, so an empty field is removed
 * explicitly and an empty host removes the table.
 * @param draft What the person typed.
 */
export function nutPatch(draft: NutDraft): AgentSettingsPatch {
    const host = draft.host.trim()
    if (host === '') return { nut: null }
    const port = Number.parseInt(draft.port, 10)
    const ups = draft.ups.trim()
    return { nut: { host, port: Number.isInteger(port) ? port : null, ups: ups === '' ? null : ups } }
}

/** What the person typed for one uptime check. */
export interface CheckDraft {
    readonly name: string
    readonly kind: 'http' | 'tcp'
    readonly target: string
    readonly interval: string
    readonly timeout: string
    readonly expectStatus: string
    readonly allowPrivate: boolean
    readonly threshold: string
}

const numberText = (value: number | undefined) => (value === undefined ? '' : String(value))

/**
 * Reads a stored check into text for its row.
 * @param check Check in the spelling of the settings file.
 */
export function draftOf(check: UptimeCheck): CheckDraft {
    return {
        name: check.name,
        kind: check.kind,
        target: check.target,
        interval: numberText(check.interval_s),
        timeout: numberText(check.timeout_s),
        expectStatus: numberText(check.expect_status),
        allowPrivate: check.allow_private === true,
        threshold: numberText(check.failure_threshold),
    }
}

/** A new row with every optional field left to the agent default. */
export const EMPTY_CHECK: CheckDraft = {
    name: '',
    kind: 'http',
    target: '',
    interval: '',
    timeout: '',
    expectStatus: '',
    allowPrivate: false,
    threshold: '',
}

/**
 * Reads the stored checks out of a state.
 * @param state Settings of the agent.
 */
export function storedChecks(state: AgentSettingsState): readonly UptimeCheck[] {
    const value = entryOf(state, 'uptime.check')?.effective
    return Array.isArray(value) ? (value as UptimeCheck[]) : []
}

function wholeNumber(value: string): number | undefined {
    const parsed = Number(value)
    return value.trim() !== '' && Number.isInteger(parsed) ? parsed : undefined
}

/**
 * Checks a row for what the page can know without the agent: a name, a target and numbers that are numbers.
 * The ranges are the agent's, it clamps them and reports each change.
 * @param draft The row.
 * @param limits Limits of the agent for the name.
 * @returns The first problem in words, or `undefined`.
 */
export function draftProblem(draft: CheckDraft, limits: UptimeLimits): string | undefined {
    if (draft.name.trim() === '') return 'Give the check a name.'
    if (draft.name.trim().length > limits.nameMaxChars)
        return `The name is longer than ${limits.nameMaxChars} characters.`
    if (draft.target.trim() === '') return draft.kind === 'http' ? 'Enter a web address.' : 'Enter host:port.'
    const numbers = [draft.interval, draft.timeout, draft.threshold, draft.kind === 'http' ? draft.expectStatus : '']
    const bad = numbers.some((value) => value.trim() !== '' && wholeNumber(value) === undefined)
    return bad ? 'Numbers must be whole numbers.' : undefined
}

/**
 * Turns a row into a check of the settings file. Blank optional fields stay out, so the agent default applies.
 * @param draft The row.
 */
export function checkOf(draft: CheckDraft): UptimeCheck {
    const optional = {
        interval_s: wholeNumber(draft.interval),
        timeout_s: wholeNumber(draft.timeout),
        expect_status: draft.kind === 'http' ? wholeNumber(draft.expectStatus) : undefined,
        failure_threshold: wholeNumber(draft.threshold),
        allow_private: draft.allowPrivate ? true : undefined,
    }
    return {
        name: draft.name.trim(),
        kind: draft.kind,
        target: draft.target.trim(),
        ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
    }
}

/**
 * Builds the patch that replaces the list of checks. An empty list removes the table.
 * @param drafts The rows.
 */
export function checksPatch(drafts: readonly CheckDraft[]): AgentSettingsPatch {
    return drafts.length === 0 ? { uptime: null } : { uptime: { check: drafts.map(checkOf) } }
}

/**
 * Groups the refused keys of a change by key.
 * @param errors Errors of the agent.
 */
export function errorsByKey(errors: readonly AgentSettingsFieldError[]): ReadonlyMap<string, readonly string[]> {
    const byKey = new Map<string, string[]>()
    for (const { key, reason } of errors) byKey.set(key, [...(byKey.get(key) ?? []), reason])
    return byKey
}

/**
 * Finds the reasons that belong to one row of the uptime list, whether the agent named the row or one of its fields.
 * @param errors Errors of the agent.
 * @param index Zero based row.
 */
export function rowErrors(errors: readonly AgentSettingsFieldError[], index: number): readonly string[] {
    const row = `uptime.check[${index}]`
    return errors
        .filter(({ key }) => key === row || key.startsWith(`${row}.`))
        .map(({ key, reason }) => (key === row ? reason : `${key.slice(row.length + 1)}: ${reason}`))
}

/**
 * Words the numbers the agent moved into its limits.
 * @param result The stored change.
 */
export function clampNotices(result: AgentSettingsApplied): readonly string[] {
    return result.clamped.map(
        ({ key, requested, applied }) => `${key}: ${requested} is outside the limits of the agent, ${applied} is used.`,
    )
}

/** A stored change that the agent has not confirmed yet. */
export interface PendingApply {
    readonly startedAt: number
    readonly previousRevision: string
    readonly targetRevision: string
}

/** Whether the agent took a stored change over. */
export type ApplyPhase = 'applying' | 'applied' | 'unconfirmed'

/**
 * Starts waiting for the agent to take a stored change over.
 * @param result The stored change.
 * @param now Epoch milliseconds.
 */
export function pendingOf(result: AgentSettingsApplied, now: number): PendingApply {
    return {
        startedAt: now,
        previousRevision: result.previousRevision.local,
        targetRevision: result.local.policy.revision,
    }
}

/**
 * Judges whether the agent has taken a stored change over. A change of a grant changes the policy revision the
 * agent reports in its capability report, and the page waits for that revision. Any other key leaves the revision
 * as it is, so it counts as applied once the agent had time to read the file again.
 * @param pending The change that was stored.
 * @param reportedRevision Revision of the latest capability report of the agent, `undefined` when there is none.
 * @param now Epoch milliseconds.
 */
export function applyPhase(pending: PendingApply, reportedRevision: string | undefined, now: number): ApplyPhase {
    const elapsed = now - pending.startedAt
    if (pending.targetRevision === pending.previousRevision) return elapsed >= APPLY_SETTLE_MS ? 'applied' : 'applying'
    if (reportedRevision === pending.targetRevision) return 'applied'
    return elapsed >= APPLY_CONFIRM_TIMEOUT_MS ? 'unconfirmed' : 'applying'
}

/**
 * Reads the policy revision out of the sections of a local snapshot.
 * @param sections Value of `LocalSnapshot.sections`.
 * @returns The revision of the current capability report, or `undefined` while there is none.
 */
export function reportedRevision(sections: unknown): string | undefined {
    const section = sectionByName(sectionsFromLocalSnapshot(sections), CAPABILITIES_SECTION)
    if (section.freshness !== 'current') return undefined
    return parseSectionPayload(section, AgentCapabilitiesSchema)?.policyRevision
}

/**
 * Says in words how far a stored change is.
 * @param phase Phase of the change.
 */
export function phaseMessage(phase: ApplyPhase): string {
    switch (phase) {
        case 'applying':
            return 'Applying: waiting for the agent to take the change over.'
        case 'applied':
            return 'Applied: the agent uses the new settings.'
        case 'unconfirmed':
            return 'Stored, but the agent has not confirmed it yet. It takes it over as soon as the collector runs.'
        default: {
            const unreachable: never = phase
            return unreachable
        }
    }
}

/**
 * Finds the element id a location fragment points at, so a deep link scrolls to its group once the settings loaded.
 * @param hash Fragment of the location, with or without the `#`.
 * @returns The id of the section or of one of its groups, or `undefined` for any other fragment.
 */
export function anchorOf(hash: string): string | undefined {
    const id = hash.replace(/^#/, '')
    const known = [AGENT_SETTINGS_ANCHOR_PREFIX, ...AGENT_SETTINGS_GROUPS.map(agentSettingsAnchor)]
    return known.includes(id) ? id : undefined
}
