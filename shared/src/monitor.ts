import { z } from 'zod'

const name = z.string().trim().min(1).max(160)
export const MonitorIdentitySchema = z.object({
    name,
    platform: z.string().trim().min(1).max(80),
    workload: z.string().max(512).nullish(),
    hostname: name.nullish(),
    arch: name.nullish(),
    osVersion: name.nullish(),
})
export const MonitorMetricSchema = z.object({
    key: z
        .string()
        .min(1)
        .max(220)
        .regex(/^[a-zA-Z0-9_.:-]+$/),
    label: name,
    unit: z.string().max(32),
    value: z.number().min(-1e50).max(1e50).nullable(),
    group: z.enum(['cpu', 'gpu', 'memory', 'power', 'temperature', 'storage', 'network', 'system']),
    reason: z.string().max(512).optional(),
    scope: z.string().max(256).optional(),
})
export const MonitorSampleSchema = z
    .object({
        at: z.iso.datetime({ offset: true }),
        metrics: z.array(MonitorMetricSchema).min(1).max(4096),
    })
    .refine(({ metrics }) => new Set(metrics.map((metric) => metric.key)).size === metrics.length, {
        message: 'Metric keys must be unique in a sample',
    })
export type MonitorIdentity = z.infer<typeof MonitorIdentitySchema>
export type MonitorMetric = z.infer<typeof MonitorMetricSchema>
export type MonitorSample = z.infer<typeof MonitorSampleSchema>
const timestamp = z.iso.datetime({ offset: true })
const position = z.number().int().min(0).max(2147483646)
export const MonitorFolderSchema = z.object({ id: z.uuid(), name, position })
export const MonitorFolderPatchSchema = z.object({ name: name.optional(), position: position.optional() }).strict()
export const MonitorNodePatchSchema = MonitorFolderPatchSchema.extend({ folderId: z.uuid().nullable().optional() })
export const MonitorNodeSchema = MonitorIdentitySchema.extend({
    id: z.uuid(),
    folderId: z.uuid().nullable(),
    position,
    lastSeen: timestamp.nullable(),
})
export const MonitorTreeSchema = z.object({ nodes: z.array(MonitorNodeSchema), folders: z.array(MonitorFolderSchema) })
export const MonitorLiveSchema = z.object({ at: timestamp.nullable(), metrics: z.array(MonitorMetricSchema) })
export const MonitorPointSchema = z.object({ at: timestamp, value: z.number(), min: z.number(), max: z.number() })
export const MonitorHistorySchema = z.object({ resolutionSeconds: z.number(), points: z.array(MonitorPointSchema) })
export const MonitorSeriesSchema = z.object({
    resolutionSeconds: z.number(),
    series: z.record(z.string(), z.array(MonitorPointSchema)),
})
export const MonitorRangeSchema = z.enum(['15m', '1h', '24h', '7d', '30d']).default('15m')
export type MonitorNode = z.infer<typeof MonitorNodeSchema>
export type MonitorFolder = z.infer<typeof MonitorFolderSchema>
export type MonitorTree = z.infer<typeof MonitorTreeSchema>
export type MonitorLive = z.infer<typeof MonitorLiveSchema>
export type MonitorHistory = z.infer<typeof MonitorHistorySchema>
