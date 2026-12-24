import { z } from 'zod'
import { withSectionMeta } from '../monitor-sections.js'

/** Section name for explicitly watched process aggregates. */
export const WATCHED_PROCESSES_SECTION = 'watchedProcesses'

/** Maximum number of process names watched on one node. */
export const WATCHED_PROCESSES_LIMIT = 20

/** Maximum length of one watched process name. */
export const WATCHED_PROCESS_NAME_MAX_LEN = 120

/** Aggregate snapshot for one watched process name across all running processes. */
export const WatchedProcessEntrySchema = z.object({
    name: z.string().min(1).max(WATCHED_PROCESS_NAME_MAX_LEN),
    instances: z.number().int().min(0),
    cpu: z.number().finite().min(0),
    memory: z.number().int().min(0),
    oldestStarted: z
        .string()
        .regex(/^\d{1,24}$/)
        .optional(),
    newestStarted: z
        .string()
        .regex(/^\d{1,24}$/)
        .optional(),
    starts: z.number().int().min(0),
})
export type WatchedProcessEntry = z.infer<typeof WatchedProcessEntrySchema>

/** Payload of the `watchedProcesses` medium-tier section. */
export const WatchedProcessesPayloadSchema = z.object({
    complete: z.boolean(),
    processes: z.array(WatchedProcessEntrySchema).max(WATCHED_PROCESSES_LIMIT),
})
export type WatchedProcessesPayload = z.infer<typeof WatchedProcessesPayloadSchema>

/** The `watchedProcesses` section with standard section metadata. */
export const WatchedProcessesSectionSchema = withSectionMeta(WatchedProcessesPayloadSchema)
export type WatchedProcessesSection = z.infer<typeof WatchedProcessesSectionSchema>
