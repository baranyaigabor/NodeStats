import { z } from 'zod'
import { SECTION_META_SHAPE } from '../monitor-sections.js'

/** Section name for startup items and services. */
export const STARTUP_ITEMS_SECTION = 'startupItems'

/** Read capability that switches the `startupItems` section on. */
export const STARTUP_INVENTORY_CAPABILITY = 'startupInventory'

/** `config.toml` key that grants `startupInventory`. */
export const STARTUP_INVENTORY_CONFIG_KEY = 'allow_startup_inventory'

/** Write capability that allows changing user startup items and services. */
export const SERVICE_CONTROL_CAPABILITY = 'serviceControl'

/** `config.toml` key that grants `serviceControl`. */
export const SERVICE_CONTROL_CONFIG_KEY = 'allow_service_control'

/** Control channel feature advertised in `hello.features` when the agent handles `startupItemAction`. */
export const STARTUP_ITEM_ACTION_FEATURE = 'startupItemAction.v1'

/** Allowed mutations on a startup item or service. Items are never deleted. */
export const STARTUP_ITEM_ACTIONS = ['enable', 'disable', 'start', 'stop', 'restart'] as const

export const StartupItemActionSchema = z.enum(STARTUP_ITEM_ACTIONS)
export type StartupItemAction = z.infer<typeof StartupItemActionSchema>

/** Request arguments for the `startupItemAction` command and endpoint. */
export const StartupItemActionArgsSchema = z
    .object({
        id: z.string().min(1).max(128),
        action: StartupItemActionSchema,
    })
    .strict()
export type StartupItemActionArgs = z.infer<typeof StartupItemActionArgsSchema>

/** Outcome status reported by an agent for a `startupItemAction` command. */
export const StartupItemActionOutcomeSchema = z.enum(['done', 'denied', 'unavailable', 'notSupported', 'failed'])
export type StartupItemActionOutcome = z.infer<typeof StartupItemActionOutcomeSchema>

/** Live state observed by the agent after re-reading the startup item following an action. */
export const StartupItemObservedStateSchema = z.object({
    enabled: z.boolean(),
    running: z.boolean(),
    pid: z.number().int().positive().optional(),
})
export type StartupItemObservedState = z.infer<typeof StartupItemObservedStateSchema>

/** Typed result payload returned by `startupItemAction`. */
export const StartupItemActionResultSchema = z.object({
    status: StartupItemActionOutcomeSchema,
    itemId: z.string().min(1).max(128),
    action: StartupItemActionSchema,
    observed: StartupItemObservedStateSchema.optional(),
    reason: z.string().max(300).optional(),
})
export type StartupItemActionResult = z.infer<typeof StartupItemActionResultSchema>

/** Platform mechanism that owns a startup item. */
export const STARTUP_ITEM_KINDS = [
    'launchAgent',
    'launchDaemon',
    'systemdUnit',
    'xdgAutostart',
    'registryRun',
    'startupFolder',
    'windowsService',
    'scheduledTask',
] as const

export const StartupItemKindSchema = z.enum(STARTUP_ITEM_KINDS)
export type StartupItemKind = z.infer<typeof StartupItemKindSchema>

/** Whether a startup item belongs to the current user or the whole machine. */
export const STARTUP_ITEM_SCOPES = ['user', 'system'] as const

export const StartupItemScopeSchema = z.enum(STARTUP_ITEM_SCOPES)
export type StartupItemScope = z.infer<typeof StartupItemScopeSchema>

/** One startup item or service reported by the `startupItems` section. */
export const StartupItemSchema = z.object({
    /** Stable deterministic identifier across refreshes. */
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(256),
    kind: StartupItemKindSchema,
    publisher: z.string().max(256).optional(),
    path: z.string().max(1024).optional(),
    scope: StartupItemScopeSchema,
    enabled: z.boolean(),
    running: z.boolean(),
    pid: z.number().int().positive().optional(),
    changeable: z.boolean(),
    changeReason: z.string().max(256).optional(),
})
export type StartupItem = z.infer<typeof StartupItemSchema>

/** Payload of the `startupItems` section. */
export const StartupItemsPayloadSchema = z.object({
    platform: z.string().min(1).max(32),
    items: z.array(StartupItemSchema).max(512),
    partialReasons: z.array(z.string().max(256)).max(64),
    total: z.number().int().nonnegative().optional(),
    truncated: z.boolean().optional(),
})
export type StartupItemsPayload = z.infer<typeof StartupItemsPayloadSchema>

/** The `startupItems` section: slow tier, delivered on change, gated by `startupInventory`. */
export const StartupItemsSectionSchema = z.object({
    ...SECTION_META_SHAPE,
    ...StartupItemsPayloadSchema.partial().shape,
})
export type StartupItemsSection = z.infer<typeof StartupItemsSectionSchema>
