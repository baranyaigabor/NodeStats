import { z } from 'zod'
import { alertNoDataBehaviorSchema } from './alerts.js'
import { WATCHED_PROCESS_NAME_MAX_LEN } from './sections/watched-processes.js'

/** Kinds of process alert rules. */
export const PROCESS_RULE_KINDS = ['notRunning', 'cpuAbove', 'memoryAbove', 'restarting'] as const
export const ProcessRuleKindSchema = z.enum(PROCESS_RULE_KINDS)
export type ProcessRuleKind = z.infer<typeof ProcessRuleKindSchema>

/** Maximum number of process alert rules one account can create. */
export const PROCESS_RULE_MAX_RULES = 50

/** Bounds for sustained duration (or restart counting window) in minutes. */
export const PROCESS_RULE_MIN_DURATION_MINUTES = 1
export const PROCESS_RULE_MAX_DURATION_MINUTES = 1440

/** Default duration / window minutes per rule kind. */
export const PROCESS_RULE_DEFAULT_DURATION_MINUTES: Readonly<Record<ProcessRuleKind, number>> = {
    notRunning: 1,
    cpuAbove: 10,
    memoryAbove: 5,
    restarting: 10,
}

/** Bounds for CPU threshold in percent (100 = 1 full core). */
export const PROCESS_RULE_MIN_CPU_PERCENT = 1
export const PROCESS_RULE_MAX_CPU_PERCENT = 100_000
export const PROCESS_RULE_DEFAULT_CPU_PERCENT = 90

/** Bounds for memory threshold in bytes. */
export const PROCESS_RULE_MIN_MEMORY_BYTES = 1
export const PROCESS_RULE_MAX_MEMORY_BYTES = 10 * 1024 ** 4
export const PROCESS_RULE_DEFAULT_MEMORY_BYTES = 1024 ** 3

/** Bounds for restart count threshold within the window. */
export const PROCESS_RULE_MIN_RESTART_COUNT = 1
export const PROCESS_RULE_MAX_RESTART_COUNT = 1000
export const PROCESS_RULE_DEFAULT_RESTART_COUNT = 3

const timestamp = z.iso.datetime({ offset: true })
const processNameSchema = z.string().trim().min(1).max(WATCHED_PROCESS_NAME_MAX_LEN)
const durationMinutesSchema = z
    .number()
    .int()
    .min(PROCESS_RULE_MIN_DURATION_MINUTES)
    .max(PROCESS_RULE_MAX_DURATION_MINUTES)

const commonFields = {
    nodeId: z.uuid(),
    processName: processNameSchema,
    noData: alertNoDataBehaviorSchema.default('keep'),
    enabled: z.boolean().default(true),
    confirmed: z.boolean().default(false),
}

/** Input schema for creating a process alert rule. */
export const ProcessRuleInputSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('notRunning'),
        threshold: z.null().optional().default(null),
        durationMinutes: durationMinutesSchema.default(PROCESS_RULE_DEFAULT_DURATION_MINUTES.notRunning),
        ...commonFields,
    }),
    z.object({
        kind: z.literal('cpuAbove'),
        threshold: z
            .number()
            .finite()
            .min(PROCESS_RULE_MIN_CPU_PERCENT)
            .max(PROCESS_RULE_MAX_CPU_PERCENT)
            .default(PROCESS_RULE_DEFAULT_CPU_PERCENT),
        durationMinutes: durationMinutesSchema.default(PROCESS_RULE_DEFAULT_DURATION_MINUTES.cpuAbove),
        ...commonFields,
    }),
    z.object({
        kind: z.literal('memoryAbove'),
        threshold: z
            .number()
            .finite()
            .min(PROCESS_RULE_MIN_MEMORY_BYTES)
            .max(PROCESS_RULE_MAX_MEMORY_BYTES)
            .default(PROCESS_RULE_DEFAULT_MEMORY_BYTES),
        durationMinutes: durationMinutesSchema.default(PROCESS_RULE_DEFAULT_DURATION_MINUTES.memoryAbove),
        ...commonFields,
    }),
    z.object({
        kind: z.literal('restarting'),
        threshold: z
            .number()
            .int()
            .min(PROCESS_RULE_MIN_RESTART_COUNT)
            .max(PROCESS_RULE_MAX_RESTART_COUNT)
            .default(PROCESS_RULE_DEFAULT_RESTART_COUNT),
        durationMinutes: durationMinutesSchema.default(PROCESS_RULE_DEFAULT_DURATION_MINUTES.restarting),
        ...commonFields,
    }),
])
export type ProcessRuleInput = z.infer<typeof ProcessRuleInputSchema>

/** Input schema for patching an existing process alert rule. */
export const ProcessRuleUpdateSchema = z
    .strictObject({
        nodeId: z.uuid().optional(),
        processName: processNameSchema.optional(),
        kind: ProcessRuleKindSchema.optional(),
        threshold: z.number().finite().nullable().optional(),
        durationMinutes: durationMinutesSchema.optional(),
        noData: alertNoDataBehaviorSchema.optional(),
        enabled: z.boolean().optional(),
        confirmed: z.boolean().optional(),
    })
    .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field to update.' })
export type ProcessRuleUpdate = z.infer<typeof ProcessRuleUpdateSchema>

/** Optional query parameters when listing process alert rules. */
export const ProcessRuleListQuerySchema = z.object({
    nodeId: z.uuid().optional(),
})
export type ProcessRuleListQuery = z.infer<typeof ProcessRuleListQuerySchema>

/** One stored process alert rule. */
export const ProcessRuleSchema = z.object({
    id: z.uuid(),
    nodeId: z.uuid(),
    processName: z.string(),
    kind: ProcessRuleKindSchema,
    threshold: z.number().nullable(),
    durationMinutes: z.number().int(),
    noData: alertNoDataBehaviorSchema,
    enabled: z.boolean(),
    confirmed: z.boolean(),
    seenAt: timestamp.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
})
export type ProcessRule = z.infer<typeof ProcessRuleSchema>

/** List response for process alert rules of an account. */
export const ProcessRuleListSchema = z.object({
    rules: z.array(ProcessRuleSchema),
})
export type ProcessRuleList = z.infer<typeof ProcessRuleListSchema>
