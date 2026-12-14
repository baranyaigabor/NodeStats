/**
 * Shared contracts of the command palette. The catalog is plain data: providers describe entries, the
 * palette ranks and renders them and never knows which screen produced an entry.
 * @module
 */

/** Top level category of a palette entry. It drives grouping, ranking labels and the empty-query layout. */
export type PaletteEntryKind = 'view' | 'node' | 'workload' | 'action'

/**
 * Symbolic icon of an entry. Entries stay serializable data, so the palette maps these keys to components
 * with an exhaustive record.
 */
export type PaletteIconKey =
    | 'workspace'
    | 'fleet'
    | 'prometheus'
    | 'compare'
    | 'link'
    | 'download'
    | 'settings'
    | 'profile'
    | 'connect'
    | 'node'
    | 'local-node'
    | 'workload'
    | 'workloads'
    | 'events'
    | 'storage'
    | 'tasks'
    | 'force-quit'
    | 'start'
    | 'stop'
    | 'restart'
    | 'logs'
    | 'snooze'

/** Machine readable cause of a disabled entry. Tests and assistive messages rely on the code, not the text. */
export type PaletteDisabledCode =
    'signed-out' | 'local-disabled' | 'offline' | 'read-only' | 'capability-missing' | 'unsupported'

/** Current availability of an entry. A disabled entry always explains itself. */
export type PaletteAvailability =
    | { readonly enabled: true }
    | { readonly enabled: false; readonly code: PaletteDisabledCode; readonly reason: string }

/** One searchable and runnable item of the palette. */
export interface PaletteEntry {
    /** Stable identifier, unique inside one account. Recent items are remembered by this value. */
    readonly id: string
    readonly kind: PaletteEntryKind
    readonly title: string
    /** Second line that disambiguates identical titles, for example the node and the workload path. */
    readonly subtitle?: string
    /** Short label shown at the end of the row. Defaults to the kind label. */
    readonly badge?: string
    /** Extra search terms: aliases, verbs and platform words. They never render. */
    readonly keywords?: readonly string[]
    readonly icon: PaletteIconKey
    /** Evaluated when the list renders and again right before `run`, so a stale answer can never run. */
    availability(): PaletteAvailability
    /** Starts the existing flow of the application. Destructive flows keep their own confirmation dialog. */
    run(): void
}

/**
 * Source of palette entries. Screens register one provider each. A later package adds alert snoozing
 * by registering another provider; the palette itself does not change.
 */
export interface PaletteProvider {
    /** Unique per source. Registering the same id again replaces the previous snapshot. */
    readonly id: string
    /** Account the entries were built for, or `null` for a signed-out local desktop session. */
    readonly account: string | null
    readonly entries: readonly PaletteEntry[]
}
