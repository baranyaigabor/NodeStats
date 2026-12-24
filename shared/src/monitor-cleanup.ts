import { z } from 'zod'
import {
    CLEANUP_FACTS_MAX_GROUPS,
    CLEANUP_INVENTORY_MAX_RESOURCES,
    CLEANUP_RESOURCE_KINDS,
    CleanupProjectFactsSchema,
    CleanupRepositoryFactsSchema,
    CleanupResourceFactsSchema,
    CleanupResourceKindSchema,
    type CleanupResourceKind,
} from './sections/workloads.js'

/** Largest number of items one cleanup job may carry. The agent accepts more, the result frame must stay small. */
export const CLEANUP_MAX_ITEMS_PER_JOB = 64

/** Attempts one item gets over the first run and its retries, equal to the limit of the agent. */
export const CLEANUP_MAX_ATTEMPTS = 3

/** How long a successful dry run may be approved. Afterwards the inventory is likely to have moved on. */
export const CLEANUP_APPROVAL_WINDOW_MS = 900_000

/** Age of the stored inventory after which it is shown as stale and cannot be used to start a job. */
export const CLEANUP_INVENTORY_STALE_MS = 3_600_000

/** Number of jobs kept per node. Older finished jobs are removed when a new one is stored. */
export const CLEANUP_JOBS_PER_NODE = 50

/** Maximum number of explicit pins and pattern protections stored per node. */
export const CLEANUP_MAX_PROTECTIONS_PER_NODE = 200

/** Window after a succeeded/partial cleanup during which a reappearing object counts as a regret. */
export const CLEANUP_REGRET_WINDOW_MS = 48 * 60 * 60 * 1000

/** Grace period for objects recreated by the same compose project after cleanup (normal restart, not a regret). */
export const CLEANUP_REGRET_COMPOSE_GRACE_MS = 5 * 60 * 1000

/** Number of times an object must be unticked after "Select recommended" before suggesting a pin. */
export const CLEANUP_UNTICK_SUGGESTION_THRESHOLD = 3

/** Maximum number of last-seen-running observation keys kept per node. */
export const CLEANUP_HISTORY_MAX_OBSERVATIONS_PER_NODE = 1000

/** Maximum number of regret records kept per node. */
export const CLEANUP_HISTORY_MAX_REGRETS_PER_NODE = 200

/** Maximum number of user untick/choice rows kept per node. */
export const CLEANUP_HISTORY_MAX_CHOICES_PER_NODE = 200

/** Time a cleanup command gets on the agent before its outcome counts as unknown. */
export const CLEANUP_EXECUTION_TIMEOUT_MS = 300_000

/** Wire version of the `cleanupInventory` section. Version 2 adds `facts`, `projects` and `repositories`; version 1 is still read. */
export const CLEANUP_INVENTORY_VERSION = 2

const timestamp = z.iso.datetime({ offset: true })
const shortText = (max: number) =>
    z
        .string()
        .trim()
        .min(1)
        .max(max)
        .refine((text) => !text.includes('\u0000'), 'The text contains a null character')

const SEGMENT = '[^/\\u0000-\\u001f]'
const ITEM_ID_PATTERN = new RegExp(
    `^(docker|kubernetes|system)/${SEGMENT}{1,200}/${SEGMENT}{1,200}/(${CLEANUP_RESOURCE_KINDS.join('|')})/${SEGMENT}{1,200}$`,
)

/**
 * Stable logical id of an inventory object, `engine/cluster/namespace/kind/name`. It is an opaque handle: the
 * server resolves it against the stored inventory and never turns it into a path or a command line.
 */
export const CleanupItemIdSchema = z
    .string()
    .max(820)
    .regex(ITEM_ID_PATTERN, 'The item id is not an inventory object id')

/** Kind segment of an item id. */
export function cleanupKindOfId(id: string): CleanupResourceKind | null {
    const match = ITEM_ID_PATTERN.exec(id)
    return (match?.[2] as CleanupResourceKind | undefined) ?? null
}

export const CleanupAccessSchema = z.enum(['available', 'unavailable', 'denied', 'unsupported', 'unknown'])
export type CleanupAccess = z.infer<typeof CleanupAccessSchema>

/** One selectable object of the `cleanupInventory` section. */
export const CleanupInventoryResourceSchema = z.object({
    id: CleanupItemIdSchema,
    kind: CleanupResourceKindSchema,
    engine: shortText(16),
    name: shortText(300),
    instance: shortText(300),
    estimatedBytes: z.number().int().min(0).optional(),
    inUse: z.boolean(),
    executable: z.boolean(),
    facts: CleanupResourceFactsSchema.optional().catch(undefined),
})
export type CleanupInventoryResource = z.infer<typeof CleanupInventoryResourceSchema>

export const CleanupKindTotalsSchema = z.object({
    kind: CleanupResourceKindSchema,
    count: z.number().int().min(0),
    inUseCount: z.number().int().min(0),
    reclaimableBytes: z.number().int().min(0),
})
export type CleanupKindTotals = z.infer<typeof CleanupKindTotalsSchema>

const tolerantResources = z
    .array(z.unknown())
    .max(CLEANUP_INVENTORY_MAX_RESOURCES)
    .transform((entries) =>
        entries.flatMap((entry) => {
            const parsed = CleanupInventoryResourceSchema.safeParse(entry)
            return parsed.success ? [parsed.data] : []
        }),
    )

/** The `cleanupInventory` sample section as the agent delivers it. A resource that does not parse is dropped. */
export const CleanupInventoryPayloadSchema = z.object({
    version: z.number().int().min(1),
    engines: z.object({ docker: CleanupAccessSchema, kubernetes: CleanupAccessSchema }),
    systemLog: CleanupAccessSchema,
    complete: z.boolean(),
    summary: z.array(CleanupKindTotalsSchema).max(CLEANUP_RESOURCE_KINDS.length),
    resources: tolerantResources,
    projects: z.array(CleanupProjectFactsSchema).max(CLEANUP_FACTS_MAX_GROUPS).optional().catch(undefined),
    repositories: z.array(CleanupRepositoryFactsSchema).max(CLEANUP_FACTS_MAX_GROUPS).optional().catch(undefined),
})
export type CleanupInventoryPayload = z.infer<typeof CleanupInventoryPayloadSchema>

/** Risk levels of the assessment, from the safest to removal that is refused. See `docs/plans/smart-cleanup.md`. */
export const CLEANUP_RISK_LEVELS = ['safe', 'low', 'medium', 'high', 'protected'] as const
export const CleanupRiskLevelSchema = z.enum(CLEANUP_RISK_LEVELS)
export type CleanupRiskLevel = z.infer<typeof CleanupRiskLevelSchema>

export const CleanupRecoverabilitySchema = z.enum([
    'regenerable',
    'repullable',
    'rebuildable',
    'irrecoverable',
    'unknown',
])
export const CleanupStillNeededSchema = z.enum(['unlikely', 'possible', 'likely', 'unknown'])
export const CleanupDisruptionSchema = z.enum(['none', 'restartCost', 'breaksRollback', 'breaksService', 'unknown'])

/** One reason of an assessment. `fact` is observed, `hint` is inferred from a name and is shown as such. */
export const CleanupRiskReasonSchema = z.object({
    code: z.string().min(1).max(48),
    direction: z.enum(['baseline', 'raise', 'lower', 'protect']),
    strength: z.enum(['fact', 'hint']),
    text: z.string().min(1).max(200),
})
export type CleanupRiskReason = z.infer<typeof CleanupRiskReasonSchema>

/**
 * Dependency execution rank for cleanup items: stopped containers first, then images (and dangling layers),
 * then volumes, then build cache, then read-only/other kinds.
 * @param kind The kind of inventory object.
 */
export function cleanupExecutionOrder(kind: CleanupResourceKind): number {
    switch (kind) {
        case 'stoppedContainer':
            return 0
        case 'image':
        case 'danglingLayer':
            return 1
        case 'volume':
            return 2
        case 'buildCache':
            return 3
        case 'unusedClaim':
        case 'finishedPod':
        case 'systemLog':
            return 4
        default: {
            const unreachable: never = kind
            return unreachable
        }
    }
}

/**
 * Sorts cleanup items by dependency order (stopped containers → images → volumes → build cache), preserving
 * the relative order of items with the same rank. Does not mutate the input array.
 * @param items The items to order.
 */
export function sortCleanupItemsByDependency<T extends { kind: CleanupResourceKind }>(items: readonly T[]): T[] {
    return items
        .map((item, index) => ({ item, index, rank: cleanupExecutionOrder(item.kind) }))
        .sort((left, right) => left.rank - right.rank || left.index - right.index)
        .map(({ item }) => item)
}

/** How risky removing one object is, and why. Computed by `assessCleanupInventory`, never sent by the agent. */
export const CleanupAssessmentSchema = z.object({
    level: CleanupRiskLevelSchema,
    recoverability: CleanupRecoverabilitySchema,
    stillNeeded: CleanupStillNeededSchema,
    disruption: CleanupDisruptionSchema,
    /** Strongest reason first. Never empty. */
    reasons: z.array(CleanupRiskReasonSchema).min(1).max(12),
    /** Whether "Select recommended" ticks it (`safe` or `low`, selectable, not protected). */
    recommended: z.boolean(),
    /** Stopped container bundle id when this object belongs to a single-container bundle, otherwise `null`. */
    bundleId: z.string().min(1).max(820).nullable().optional(),
    /** Version of the rule table that produced it. */
    ruleset: z.number().int().min(1),
})
export type CleanupAssessment = z.infer<typeof CleanupAssessmentSchema>

/** A stopped container grouped with images and volumes held exclusively by it. */
export const CleanupBundleSchema = z.object({
    bundleId: CleanupItemIdSchema,
    containerId: CleanupItemIdSchema,
    containerName: shortText(300),
    memberIds: z.array(CleanupItemIdSchema).min(2).max(CLEANUP_INVENTORY_MAX_RESOURCES),
    reclaimableBytes: z.number().int().min(0),
    level: CleanupRiskLevelSchema,
})
export type CleanupBundle = z.infer<typeof CleanupBundleSchema>

/** A resource of the inventory as the account sees it, with the reason it cannot be selected, if any, and its assessment. */
export const CleanupResourceViewSchema = CleanupInventoryResourceSchema.extend({
    selectable: z.boolean(),
    blockedReason: z.string().max(200).nullable(),
    /** `null` only from a server older than the assessment. */
    assessment: CleanupAssessmentSchema.nullable(),
})
export type CleanupResourceView = z.infer<typeof CleanupResourceViewSchema>

export const CLEANUP_INVENTORY_STATES = ['unknown', 'available', 'stale'] as const

/** Inventory of one node. `revision` changes whenever the set of objects or their use changes, not their size. */
export const CleanupInventoryViewSchema = z.object({
    state: z.enum(CLEANUP_INVENTORY_STATES),
    revision: z.string().max(64).nullable(),
    collectedAt: timestamp.nullable(),
    receivedAt: timestamp.nullable(),
    complete: z.boolean(),
    engines: z.object({ docker: CleanupAccessSchema, kubernetes: CleanupAccessSchema }).nullable(),
    systemLog: CleanupAccessSchema.nullable(),
    summary: z.array(CleanupKindTotalsSchema),
    resources: z.array(CleanupResourceViewSchema).max(CLEANUP_INVENTORY_MAX_RESOURCES),
    /** Whether the node agent reports `cleanupBundles.v1` and executes jobs in dependency order. */
    bundlesSupported: z.boolean().default(false),
    /** Stopped containers grouped with images and volumes held exclusively by them. */
    bundles: z.array(CleanupBundleSchema).max(CLEANUP_INVENTORY_MAX_RESOURCES).default([]),
})
export type CleanupInventoryView = z.infer<typeof CleanupInventoryViewSchema>

/** Why a resource cannot be selected, or `null` when it can. */
export function cleanupBlockedReason(
    resource: Pick<CleanupInventoryResource, 'kind' | 'inUse' | 'executable'>,
): string | null {
    if (resource.kind === 'systemLog') return 'System logs are rotated by their provider, not removed here'
    if (!resource.executable) return 'This kind of object is listed read-only'
    return resource.inUse ? 'The object is in use' : null
}

/** An object the user selected: its id and the runtime object the user saw, so a recreated object is noticed. */
export const CleanupItemRefSchema = z.object({ id: CleanupItemIdSchema, instance: shortText(300) }).strict()
export type CleanupItemRef = z.infer<typeof CleanupItemRefSchema>

const uniqueIds = (items: readonly { id: string }[]) => new Set(items.map(({ id }) => id)).size === items.length

/** Body that starts a dry run of the selected objects. Selecting is always item by item, never a prune of a kind. */
export const CleanupDryRunInputSchema = z
    .object({
        jobId: z.uuid().optional(),
        items: z
            .array(CleanupItemRefSchema)
            .min(1)
            .max(CLEANUP_MAX_ITEMS_PER_JOB)
            .refine(uniqueIds, 'An item is selected twice'),
    })
    .strict()
export type CleanupDryRunInput = z.infer<typeof CleanupDryRunInputSchema>

/** Body of the approval. It refers to a dry run, the items are the ones that dry run would remove. */
export const CleanupApprovalInputSchema = z.object({ jobId: z.uuid().optional(), dryRunId: z.uuid() }).strict()
export type CleanupApprovalInput = z.infer<typeof CleanupApprovalInputSchema>

/** Body of the retry of the failed items of a job. */
export const CleanupRetryInputSchema = z.object({ jobId: z.uuid().optional() }).strict()
export type CleanupRetryInput = z.infer<typeof CleanupRetryInputSchema>

/** One item of the `cleanup` command, exactly the four fields the agent reads. */
export const CleanupCommandItemSchema = z
    .object({
        id: CleanupItemIdSchema,
        kind: CleanupResourceKindSchema,
        name: shortText(300),
        instance: shortText(300),
    })
    .strict()

/**
 * Arguments of the `cleanup` command. The agent validates every item again right before it acts and refuses any
 * other key. The job is found again by the request key of the command, so the arguments carry no job id.
 */
export const CleanupArgsSchema = z
    .object({
        dryRun: z.boolean(),
        items: z.array(CleanupCommandItemSchema).min(1).max(CLEANUP_MAX_ITEMS_PER_JOB),
    })
    .strict()
export type CleanupArgs = z.infer<typeof CleanupArgsSchema>

export const CLEANUP_ITEM_STATUSES = [
    'pending',
    'removed',
    'wouldRemove',
    'skippedInUse',
    'skippedMissing',
    'unsupported',
    'failed',
    'cancelled',
] as const
export const CleanupItemStatusSchema = z.enum(CLEANUP_ITEM_STATUSES)
export type CleanupItemStatus = z.infer<typeof CleanupItemStatusSchema>

/**
 * What the agent reports for one item. `reclaimedBytes` is the size the agent measured for the item and is
 * left out when it could not measure it, never replaced by an estimate. `reclaimedExact` is set by the server,
 * not by the agent: `true` for a figure the agent measured per item, `false` for a share of the job total that
 * the server worked out from a text report.
 */
export const CleanupItemResultSchema = z.object({
    id: CleanupItemIdSchema,
    status: CleanupItemStatusSchema.exclude(['pending']),
    attempts: z.number().int().min(0).max(100).default(1),
    retryable: z.boolean().default(false),
    estimatedBytes: z.number().int().min(0).optional(),
    reclaimedBytes: z.number().int().min(0).optional(),
    reclaimedExact: z.boolean().optional(),
    message: z.string().trim().max(300).optional(),
})
export type CleanupItemResult = z.infer<typeof CleanupItemResultSchema>

/**
 * The outcome of a finished cleanup command. The agent of this repository sends it as `output.cleanup` with the
 * size it measured per removed item. The text report in `output.logs`, which older agents send alone, is the
 * fallback the server turns into this shape.
 */
export const CleanupOutcomeSchema = z.object({
    dryRun: z.boolean(),
    results: z.array(CleanupItemResultSchema).max(CLEANUP_MAX_ITEMS_PER_JOB),
})
export type CleanupOutcome = z.infer<typeof CleanupOutcomeSchema>

export const CLEANUP_JOB_STATUSES = [
    'queued',
    'running',
    'succeeded',
    'partial',
    'failed',
    'expired',
    'cancelled',
] as const
export const CleanupJobStatusSchema = z.enum(CLEANUP_JOB_STATUSES)
export type CleanupJobStatus = z.infer<typeof CleanupJobStatusSchema>

export const CleanupJobModeSchema = z.enum(['dryRun', 'execute'])
export type CleanupJobMode = z.infer<typeof CleanupJobModeSchema>

export const CleanupJobItemSchema = z.object({
    id: CleanupItemIdSchema,
    kind: CleanupResourceKindSchema,
    name: z.string().max(300),
    instance: z.string().max(300),
    status: CleanupItemStatusSchema,
    attempts: z.number().int().min(0),
    retryable: z.boolean(),
    estimatedBytes: z.number().int().min(0).nullable(),
    reclaimedBytes: z.number().int().min(0).nullable(),
    reclaimedExact: z.boolean(),
    message: z.string().max(300).nullable(),
    label: z.string().max(340),
})
export type CleanupJobItem = z.infer<typeof CleanupJobItemSchema>

export const CleanupTotalsSchema = z.object({
    pending: z.number().int().min(0),
    removed: z.number().int().min(0),
    wouldRemove: z.number().int().min(0),
    skippedInUse: z.number().int().min(0),
    skippedMissing: z.number().int().min(0),
    unsupported: z.number().int().min(0),
    failed: z.number().int().min(0),
    cancelled: z.number().int().min(0),
    reclaimedBytes: z.number().int().min(0),
    reclaimedUnmeasured: z.number().int().min(0),
})
export type CleanupTotals = z.infer<typeof CleanupTotalsSchema>

export const CleanupFailureSchema = z.object({ code: z.string().min(1).max(64), message: z.string().max(400) })

/** Public view of one cleanup job with the result of every item. */
export const CleanupJobSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    mode: CleanupJobModeSchema,
    status: CleanupJobStatusSchema,
    retryOf: z.uuid().nullable(),
    dryRunId: z.uuid().nullable(),
    approvedJobId: z.uuid().nullable(),
    retryJobIds: z.array(z.uuid()),
    failure: CleanupFailureSchema.nullable(),
    totals: CleanupTotalsSchema,
    items: z.array(CleanupJobItemSchema).max(CLEANUP_MAX_ITEMS_PER_JOB),
    canApprove: z.boolean(),
    canRetry: z.boolean(),
    approvableUntil: timestamp.nullable(),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
    finishedAt: timestamp.nullable(),
})
export type CleanupJob = z.infer<typeof CleanupJobSchema>

export const CleanupJobListSchema = z.object({ jobs: z.array(CleanupJobSchema).max(CLEANUP_JOBS_PER_NODE) })
export type CleanupJobList = z.infer<typeof CleanupJobListSchema>

export const CLEANUP_CHANGES = ['missing', 'recreated', 'inUse', 'notSelectable'] as const
export const CleanupInventoryChangeSchema = z.object({
    id: CleanupItemIdSchema,
    change: z.enum(CLEANUP_CHANGES),
})
export type CleanupInventoryChange = z.infer<typeof CleanupInventoryChangeSchema>

/** Body of the `INVENTORY_CHANGED` refusal: what moved between the selection and the approval. */
export const CleanupInventoryChangedSchema = z.object({
    code: z.literal('INVENTORY_CHANGED'),
    message: z.string(),
    changes: z.array(CleanupInventoryChangeSchema).max(CLEANUP_MAX_ITEMS_PER_JOB),
})
export type CleanupInventoryChanged = z.infer<typeof CleanupInventoryChangedSchema>

/** Kinds of user-defined cleanup protections: exact object pin, image repository pattern, or compose project volume pattern. */
export const CLEANUP_PROTECTION_KINDS = ['item', 'imageRepository', 'composeProjectVolume'] as const
export const CleanupProtectionKindSchema = z.enum(CLEANUP_PROTECTION_KINDS)
export type CleanupProtectionKind = z.infer<typeof CleanupProtectionKindSchema>

/** A stored protection rule for one node. */
export const CleanupProtectionSchema = z.object({
    id: z.uuid(),
    kind: CleanupProtectionKindSchema,
    value: shortText(300),
    label: z.string().trim().max(200).nullable(),
    createdAt: timestamp,
})
export type CleanupProtection = z.infer<typeof CleanupProtectionSchema>

/** Body that adds a protection pin or pattern for a node. */
export const CleanupProtectionInputSchema = z
    .object({
        kind: CleanupProtectionKindSchema,
        value: shortText(300),
        label: z.string().trim().min(1).max(200).optional(),
    })
    .strict()
    .superRefine((input, ctx) => {
        if (input.kind === 'item' && !CleanupItemIdSchema.safeParse(input.value).success) {
            ctx.addIssue({
                code: 'custom',
                path: ['value'],
                message: 'The item id is not an inventory object id',
            })
        }
    })
export type CleanupProtectionInput = z.infer<typeof CleanupProtectionInputSchema>

/** All protections configured for one node. */
export const CleanupProtectionListSchema = z.object({
    protections: z.array(CleanupProtectionSchema).max(CLEANUP_MAX_PROTECTIONS_PER_NODE),
})
export type CleanupProtectionList = z.infer<typeof CleanupProtectionListSchema>

/** What protected an object from cleanup: an exact user pin, a pattern pin, or the `nodestats.cleanup=keep` label. */
export const CLEANUP_PROTECTION_SOURCES = ['pin', 'pattern', 'label'] as const
export const CleanupProtectionSourceSchema = z.enum(CLEANUP_PROTECTION_SOURCES)
export type CleanupProtectionSource = z.infer<typeof CleanupProtectionSourceSchema>

/** One object refused because it is protected. */
export const CleanupProtectedItemSchema = z.object({
    id: CleanupItemIdSchema,
    source: CleanupProtectionSourceSchema,
    reason: z.string().min(1).max(200),
    protectionId: z.uuid().nullable(),
})
export type CleanupProtectedItem = z.infer<typeof CleanupProtectedItemSchema>

/** Body of the `409 PROTECTED` refusal when a dry run or approval includes a protected object. */
export const CleanupProtectedRefusalSchema = z.object({
    code: z.literal('PROTECTED'),
    message: z.string(),
    protectedIds: z.array(CleanupItemIdSchema).max(CLEANUP_MAX_ITEMS_PER_JOB),
    items: z.array(CleanupProtectedItemSchema).max(CLEANUP_MAX_ITEMS_PER_JOB),
})
export type CleanupProtectedRefusal = z.infer<typeof CleanupProtectedRefusalSchema>

/** Kinds of objects tracked for the cleanup regret signal (matched by repository:tag or volume name). */
export const CLEANUP_REGRET_KINDS = ['image', 'volume'] as const
export const CleanupRegretKindSchema = z.enum(CLEANUP_REGRET_KINDS)
export type CleanupRegretKind = z.infer<typeof CleanupRegretKindSchema>

/** Recorded regret for an object that reappeared within 48 hours after a cleanup job removed it. */
export const CleanupRegretSchema = z.object({
    kind: CleanupRegretKindSchema,
    pattern: shortText(300),
    displayName: z.string().trim().max(200).nullable(),
    count: z.number().int().min(1),
    lastRemovedAt: timestamp,
    lastReappearedAt: timestamp,
})
export type CleanupRegret = z.infer<typeof CleanupRegretSchema>

/** Body sent when the user unticks an object after clicking "Select recommended". */
export const CleanupChoiceInputSchema = z
    .object({
        kind: CleanupProtectionKindSchema,
        value: shortText(300),
        label: z.string().trim().min(1).max(200).optional(),
    })
    .strict()
    .superRefine((input, ctx) => {
        if (input.kind === 'item' && !CleanupItemIdSchema.safeParse(input.value).success) {
            ctx.addIssue({
                code: 'custom',
                path: ['value'],
                message: 'The item id is not an inventory object id',
            })
        }
    })
export type CleanupChoiceInput = z.infer<typeof CleanupChoiceInputSchema>

/** Result of recording a single untick choice for a node. */
export const CleanupChoiceRecordResultSchema = z.object({
    id: z.uuid(),
    kind: CleanupProtectionKindSchema,
    value: shortText(300),
    untickCount: z.number().int().min(1),
    dismissed: z.boolean(),
    suggested: z.boolean(),
})
export type CleanupChoiceRecordResult = z.infer<typeof CleanupChoiceRecordResultSchema>

/** A pin suggestion surfaced after an object or pattern was unticked at least 3 times. */
export const CleanupPinSuggestionSchema = z.object({
    id: z.uuid(),
    kind: CleanupProtectionKindSchema,
    value: shortText(300),
    label: z.string().trim().max(200).nullable(),
    untickCount: z.number().int().min(1),
    lastUntickedAt: timestamp,
})
export type CleanupPinSuggestion = z.infer<typeof CleanupPinSuggestionSchema>

/** Active pin suggestions for one node. */
export const CleanupPinSuggestionListSchema = z.object({
    suggestions: z.array(CleanupPinSuggestionSchema).max(CLEANUP_HISTORY_MAX_CHOICES_PER_NODE),
})
export type CleanupPinSuggestionList = z.infer<typeof CleanupPinSuggestionListSchema>

const CHANGE_LABELS: Record<(typeof CLEANUP_CHANGES)[number], string> = {
    missing: 'no longer in the inventory',
    recreated: 'was recreated',
    inUse: 'is now in use',
    notSelectable: 'can no longer be selected',
}

/** Words for a change between selection and approval. */
export function cleanupChangeLabel(change: CleanupInventoryChange['change']): string {
    return CHANGE_LABELS[change]
}

/** Reads a status as the words the wizard shows for one item. */
export function cleanupItemLabel(status: CleanupItemStatus, message: string | null | undefined): string {
    switch (status) {
        case 'pending':
            return 'pending'
        case 'removed':
            return 'done'
        case 'wouldRemove':
            return 'would remove'
        case 'skippedInUse':
            return 'skipped: in use'
        case 'skippedMissing':
            return 'skipped: no longer present'
        case 'unsupported':
            return 'skipped: not supported'
        case 'failed':
            return `failed: ${message?.trim() || 'no reason reported'}`
        case 'cancelled':
            return 'cancelled'
        default: {
            const unreachable: never = status
            return unreachable
        }
    }
}

/**
 * Counts the items per status and adds up the bytes that were actually freed. A removed item without a figure
 * is counted in `reclaimedUnmeasured`, so the sum is a lower bound while that count is above zero.
 */
export function summarizeCleanupItems(
    items: readonly Pick<CleanupJobItem, 'status' | 'reclaimedBytes'>[],
): CleanupTotals {
    const totals: CleanupTotals = {
        pending: 0,
        removed: 0,
        wouldRemove: 0,
        skippedInUse: 0,
        skippedMissing: 0,
        unsupported: 0,
        failed: 0,
        cancelled: 0,
        reclaimedBytes: 0,
        reclaimedUnmeasured: 0,
    }
    for (const item of items) {
        totals[item.status] += 1
        if (item.status !== 'removed') continue
        if (item.reclaimedBytes === null) totals.reclaimedUnmeasured += 1
        else totals.reclaimedBytes += item.reclaimedBytes
    }
    return totals
}

function itemCount(totals: CleanupTotals): number {
    return CLEANUP_ITEM_STATUSES.reduce((sum, status) => sum + totals[status], 0)
}

/**
 * The status of a job whose results are in. Failed items next to completed ones make the job `partial`,
 * only failed items make it `failed`, only cancelled items make it `cancelled`.
 */
export function cleanupStatusFromTotals(totals: CleanupTotals): CleanupJobStatus {
    const total = itemCount(totals)
    const unfinished = totals.failed + totals.cancelled + totals.pending
    if (unfinished === 0) return 'succeeded'
    if (totals.cancelled === total) return 'cancelled'
    return unfinished === total ? 'failed' : 'partial'
}

/** Items a retry would run again: failed in a way that may pass the next time and not out of attempts. */
export function retryableCleanupItems<Item extends Pick<CleanupJobItem, 'status' | 'retryable' | 'attempts'>>(
    items: readonly Item[],
): Item[] {
    return items.filter((item) => item.status === 'failed' && item.retryable && item.attempts < CLEANUP_MAX_ATTEMPTS)
}
