import { z } from 'zod'
import {
    PROCESS_HISTORY_DEFAULT_DAYS,
    PROCESS_HISTORY_DEFAULT_LIMIT,
    PROCESS_HISTORY_MAX_DAYS,
    PROCESS_HISTORY_MAX_ENTRIES,
    PROCESS_HISTORY_MAX_LIMIT,
    PROCESS_HISTORY_MIN_DAYS,
    PROCESS_HISTORY_MINUTE_MS,
    PROCESS_HISTORY_NAME_MAX_LEN,
    PROCESS_SAMPLE_SELECTION,
    mergeProcessSampleIntoBucket,
    processGroupName,
    processHistoryBucketStartMs,
    sanitizeProcessHistoryRow,
    summarizeProcessHistoryBuckets,
    type ProcessHistoryBucket,
    type ProcessHistoryBucketInput,
    type ProcessHistoryRow,
    type ProcessHistorySeriesPoint,
    type ProcessHistorySummary,
    type ProcessHistorySummaryEntry,
    type ProcessHistorySummaryOptions,
    type ProcessSampleInput,
} from './process-history-core.cjs'
import { ProcessSampleSelectionSchema } from './monitor-sections.js'

export {
    PROCESS_HISTORY_DEFAULT_DAYS,
    PROCESS_HISTORY_DEFAULT_LIMIT,
    PROCESS_HISTORY_MAX_DAYS,
    PROCESS_HISTORY_MAX_ENTRIES,
    PROCESS_HISTORY_MAX_LIMIT,
    PROCESS_HISTORY_MIN_DAYS,
    PROCESS_HISTORY_MINUTE_MS,
    PROCESS_HISTORY_NAME_MAX_LEN,
    PROCESS_SAMPLE_SELECTION,
    mergeProcessSampleIntoBucket,
    processGroupName,
    processHistoryBucketStartMs,
    sanitizeProcessHistoryRow,
    summarizeProcessHistoryBuckets,
    type ProcessHistoryBucket,
    type ProcessHistoryBucketInput,
    type ProcessHistoryRow,
    type ProcessHistorySeriesPoint,
    type ProcessHistorySummary,
    type ProcessHistorySummaryEntry,
    type ProcessHistorySummaryOptions,
    type ProcessSampleInput,
}

export const ProcessHistoryRowSchema = z.object({
    name: z.string().min(1).max(PROCESS_HISTORY_NAME_MAX_LEN),
    cpuAvg: z.number().finite().min(0),
    cpuPeak: z.number().finite().min(0),
    memoryPeak: z.number().int().min(0),
    diskBytes: z.number().int().min(0),
    networkBytes: z.number().int().min(0),
    maxProcesses: z.number().int().min(1),
    seenSamples: z.number().int().min(1),
})

export const ProcessHistorySummaryEntrySchema = ProcessHistoryRowSchema.extend({
    totalSamples: z.number().int().min(0),
    minutesSeen: z.number().int().min(1),
})

export const ProcessHistorySeriesPointSchema = z.object({
    at: z.iso.datetime({ offset: true }),
    bucketStartMs: z.number().int().min(0),
    sampleCount: z.number().int().min(0),
    present: z.boolean(),
    cpuAvg: z.number().finite().min(0).nullable(),
    cpuPeak: z.number().finite().min(0).nullable(),
    memoryPeak: z.number().int().min(0).nullable(),
    diskBytes: z.number().int().min(0).nullable(),
    networkBytes: z.number().int().min(0).nullable(),
    maxProcesses: z.number().int().min(1).nullable(),
    seenSamples: z.number().int().min(1).nullable(),
})

export const ProcessHistoryQuerySchema = z.object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    name: z.string().trim().min(1).max(PROCESS_HISTORY_NAME_MAX_LEN).optional(),
    limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(PROCESS_HISTORY_MAX_LIMIT)
        .default(PROCESS_HISTORY_DEFAULT_LIMIT)
        .optional(),
})
export type ProcessHistoryQuery = z.infer<typeof ProcessHistoryQuerySchema>

export const ProcessHistoryResponseSchema = z.object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    totalSamples: z.number().int().min(0),
    bucketCount: z.number().int().min(0),
    selection: ProcessSampleSelectionSchema,
    entries: z.array(ProcessHistorySummaryEntrySchema),
    selectedName: z.string().min(1).max(PROCESS_HISTORY_NAME_MAX_LEN).optional(),
    selectedEntry: ProcessHistorySummaryEntrySchema.nullable().optional(),
    series: z.array(ProcessHistorySeriesPointSchema).optional(),
})
export type ProcessHistoryResponse = z.infer<typeof ProcessHistoryResponseSchema>
