import {
    STARTUP_INVENTORY_CAPABILITY,
    STARTUP_INVENTORY_CONFIG_KEY,
    STARTUP_ITEMS_SECTION,
    StartupItemsPayloadSchema,
    type NodeCapabilityStatus,
    type StartupItem,
    type StartupItemKind,
    type StartupItemScope,
    type StartupItemsPayload,
} from '@fullstack-starter/shared'
import { hasSectionData, type NodeSection } from '@/lib/monitor/sections/section-model'

export { STARTUP_INVENTORY_CAPABILITY, STARTUP_INVENTORY_CONFIG_KEY, STARTUP_ITEMS_SECTION }

export type StartupScopeFilter = 'all' | StartupItemScope
export type StartupStatusFilter = 'all' | 'enabled' | 'disabled' | 'running'
export type StartupCapabilityState = 'enabled' | 'disabled' | 'unreported' | 'legacy'

export const MACOS_LOGIN_ITEMS_URL = 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'

const KIND_LABELS: Record<StartupItemKind, string> = {
    launchAgent: 'LaunchAgent',
    launchDaemon: 'LaunchDaemon',
    systemdUnit: 'systemd unit',
    xdgAutostart: 'XDG autostart',
    registryRun: 'Registry Run',
    startupFolder: 'Startup folder',
    windowsService: 'Windows service',
    scheduledTask: 'Scheduled task',
}

export interface StartupItemsSummary {
    readonly total: number
    readonly user: number
    readonly system: number
    readonly enabled: number
    readonly disabled: number
    readonly running: number
    readonly readOnly: number
}

export interface GroupedStartupItems {
    readonly user: readonly StartupItem[]
    readonly system: readonly StartupItem[]
}

/** Human-readable label for a startup item kind. */
export function formatStartupKind(kind: StartupItemKind): string {
    return KIND_LABELS[kind]
}

/** Whether a platform string refers to macOS. */
export function isMacOsPlatform(platform?: string): boolean {
    if (!platform) return false
    const lower = platform.trim().toLowerCase()
    return (
        lower === 'darwin' ||
        lower === 'macos' ||
        lower === 'mac os' ||
        lower.startsWith('macos ') ||
        lower.startsWith('mac os ')
    )
}

/** Reads the `startupInventory` capability state from a node capability view. */
export function startupCapabilityState(capabilities: NodeCapabilityStatus | undefined): StartupCapabilityState {
    if (!capabilities || capabilities.state === 'legacy') return 'legacy'
    if (capabilities.state !== 'current') return 'unreported'
    if (capabilities.effective[STARTUP_INVENTORY_CAPABILITY]) return 'enabled'
    return capabilities.reasons[STARTUP_INVENTORY_CAPABILITY] === 'capabilityMissing' ? 'disabled' : 'unreported'
}

/** Tolerantly parses a `startupItems` section payload. */
export function parseStartupItems(section: NodeSection | undefined): StartupItemsPayload | undefined {
    if (!section || !hasSectionData(section)) return undefined
    const parsed = StartupItemsPayloadSchema.safeParse(section.payload)
    return parsed.success ? parsed.data : undefined
}

/** Computes aggregate counts for a list of startup items. */
export function summarizeStartupItems(items: readonly StartupItem[]): StartupItemsSummary {
    let user = 0
    let system = 0
    let enabled = 0
    let disabled = 0
    let running = 0
    let readOnly = 0
    for (const item of items) {
        if (item.scope === 'user') user += 1
        else system += 1
        if (item.enabled) enabled += 1
        else disabled += 1
        if (item.running) running += 1
        if (!item.changeable) readOnly += 1
    }
    return { total: items.length, user, system, enabled, disabled, running, readOnly }
}

/** Filters startup items by search query, scope and status. */
export function filterStartupItems(
    items: readonly StartupItem[],
    query: string,
    scope: StartupScopeFilter,
    status: StartupStatusFilter,
): StartupItem[] {
    const needle = query.trim().toLowerCase()
    return items.filter((item) => {
        if (scope !== 'all' && item.scope !== scope) return false
        if (status === 'enabled' && !item.enabled) return false
        if (status === 'disabled' && item.enabled) return false
        if (status === 'running' && !item.running) return false
        if (!needle) return true
        const haystack = [
            item.name,
            item.publisher ?? '',
            item.path ?? '',
            formatStartupKind(item.kind),
            item.changeReason ?? '',
            item.pid != null ? String(item.pid) : '',
        ]
            .join(' ')
            .toLowerCase()
        return haystack.includes(needle)
    })
}

/** Splits startup items into `user` and `system` scope groups. */
export function groupStartupItems(items: readonly StartupItem[]): GroupedStartupItems {
    const user: StartupItem[] = []
    const system: StartupItem[] = []
    for (const item of items) {
        if (item.scope === 'user') user.push(item)
        else system.push(item)
    }
    return { user, system }
}
