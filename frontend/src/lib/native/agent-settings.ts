/**
 * Contract between the Settings page and the desktop shell for the agent settings of this machine. The settings
 * schema belongs to the collector (`nodestats config show`), so everything here describes the shape of its answer
 * and never the list of valid values.
 * @module
 */

/** The layers a setting can come from, from the lowest to the highest precedence. */
export type AgentSettingsLayer = 'overlay' | 'file' | 'env' | 'flag'

/** Where the effective value of a key comes from: a layer, or the built-in default. */
export type AgentSettingsSource = 'default' | AgentSettingsLayer

/** How the editor of a key looks. */
export type AgentSettingsKind = 'bool' | 'seconds' | 'mb' | 'port' | 'text' | 'list'

/** Groups of the settings, in the order the page shows them. Each one is a deep link target. */
export const AGENT_SETTINGS_GROUPS = [
    'network',
    'audit',
    'uptime',
    'image-freshness',
    'ups',
    'storage',
    'backlog',
    'sampling',
    'control',
    'management',
] as const

/** One group of the settings. */
export type AgentSettingsGroupId = (typeof AGENT_SETTINGS_GROUPS)[number]

/** Inclusive range of a numeric key with the default that applies when nothing is set. */
export interface AgentSettingsBounds {
    readonly min: number
    readonly max: number
    readonly default: number
}

/** One key of the settings schema as the collector describes it. */
export interface AgentSettingsKey {
    /** The key in file spelling, `table.key` inside a table. */
    readonly key: string
    readonly group: AgentSettingsGroupId
    readonly kind: AgentSettingsKind
    /** Whether this app may change the key at all. */
    readonly editable: boolean
    /** Whether `config.toml`, the environment or a command line switch pins the key. */
    readonly locked: boolean
    /** Whether a change only takes effect after the collector restarts. */
    readonly restartRequired: boolean
    /** The value that raises privileges, `null` when the key never does. */
    readonly raisesPrivilegeWhen: boolean | null
    /** Value of every layer, `null` where the layer does not set the key. */
    readonly layers: Readonly<Record<AgentSettingsLayer, unknown>>
    /** The value the agent uses. */
    readonly effective: unknown
    readonly source: AgentSettingsSource
    readonly bounds?: AgentSettingsBounds
}

/** The limits the agent applies to uptime checks. */
export interface UptimeLimits {
    readonly maxChecks: number
    readonly nameMaxChars: number
    readonly intervalSecs: AgentSettingsBounds
    readonly timeoutSecs: AgentSettingsBounds
    readonly failureThreshold: AgentSettingsBounds
}

/** One uptime check in the spelling of the settings file. */
export interface UptimeCheck {
    readonly name: string
    readonly kind: 'http' | 'tcp'
    readonly target: string
    readonly interval_s?: number
    readonly timeout_s?: number
    readonly expect_status?: number
    readonly allow_private?: boolean
    readonly failure_threshold?: number
}

/** A check the agent dropped while it loaded the settings, with the reason. */
export interface RejectedUptimeCheck {
    readonly name: string
    readonly reason: string
}

/** What the agent knows about one settings file. */
export interface AgentSettingsFile {
    readonly path: string
    readonly state: 'missing' | 'loaded' | 'invalid'
    readonly invalidReason: string | null
}

/** The resolved settings of one agent, the answer of `config show`. */
export interface AgentSettingsState {
    readonly schemaVersion: number
    readonly stateDir: string
    readonly entry: 'host' | 'desktop-local'
    readonly files: { readonly overlay: AgentSettingsFile; readonly file: AgentSettingsFile }
    readonly envInvalidReason: string | null
    readonly policy: {
        readonly readOnly: boolean
        readonly invalidReason: string | null
        readonly revision: string
    }
    readonly limits: { readonly uptime: UptimeLimits }
    readonly keys: readonly AgentSettingsKey[]
    readonly uptimeRejected: readonly RejectedUptimeCheck[]
}

/** The state of the paired collector of the signed in account, or why it could not be read. */
export interface AgentSettingsPaired {
    readonly state?: AgentSettingsState
    readonly error?: string
}

/** Answer of `agentSettings.read`. */
export interface AgentSettingsRead {
    readonly local: AgentSettingsState
    readonly paired: AgentSettingsPaired | null
}

/** A key the collector refused to store, with the reason. A row of the uptime list is `uptime.check[2]`. */
export interface AgentSettingsFieldError {
    readonly key: string
    readonly reason: string
}

/** A number the collector moved into its allowed range. */
export interface AgentSettingsClamp {
    readonly key: string
    readonly requested: number
    readonly applied: number
}

/** The change was stored. */
export interface AgentSettingsApplied {
    readonly ok: true
    readonly clamped: readonly AgentSettingsClamp[]
    readonly replacedInvalidOverlay: boolean
    readonly previousRevision: { readonly local: string; readonly paired: string | null }
    readonly restart: { readonly local: boolean; readonly paired: boolean }
    readonly local: AgentSettingsState
    readonly paired: AgentSettingsPaired | null
}

/** Nothing was stored: the person declined the native confirmation, or a key was refused. */
export interface AgentSettingsRefused {
    readonly ok: false
    readonly cancelled?: boolean
    readonly errors?: readonly AgentSettingsFieldError[]
    readonly local: AgentSettingsState
}

/** Answer of `agentSettings.apply`. */
export type AgentSettingsResult = AgentSettingsApplied | AgentSettingsRefused

/** A JSON merge patch in the shape of the settings file. A `null` removes a key or a table. */
export type AgentSettingsPatch = Readonly<Record<string, unknown>>

/** Bridge of the desktop shell to the settings of this machine. */
export interface AgentSettingsBridge {
    read(): Promise<AgentSettingsRead>
    apply(patch: AgentSettingsPatch): Promise<AgentSettingsResult>
}

/** Prefix of the anchor ids of the groups on the Settings page. */
export const AGENT_SETTINGS_ANCHOR_PREFIX = 'agent-settings'

/**
 * The id of the element of a group on the Settings page, and the fragment of its deep link.
 * @param group Group to point at.
 */
export function agentSettingsAnchor(group: AgentSettingsGroupId): string {
    return `${AGENT_SETTINGS_ANCHOR_PREFIX}-${group}`
}

/**
 * The address of a group of the agent settings, for a notice that tells how to switch a reading on.
 * @param group Group to point at.
 */
export function agentSettingsHref(group: AgentSettingsGroupId): string {
    return `/desktop#${agentSettingsAnchor(group)}`
}
