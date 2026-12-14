import { z } from 'zod'
import { MonitorTierSchema } from './monitor.js'

/** Version written to `manifest.json`. Increase it whenever a field becomes incompatible with older readers. */
export const SNAPSHOT_SCHEMA_VERSION = 1

/** Discriminator that identifies an incident snapshot manifest among other JSON files. */
export const SNAPSHOT_KIND = 'nodestats.incident-snapshot'

/** Name of the manifest entry inside the snapshot archive. */
export const SNAPSHOT_MANIFEST_FILE = 'manifest.json'

/** Largest number of nodes and workloads one comparison and one snapshot can contain. */
export const COMPARE_MAX_TARGETS = 8

const MAX_METRICS = 512
const MAX_FILES = 128
const MAX_PATH_LENGTH = 160
const safePath = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9][A-Za-z0-9._\-/]*$/
const timestamp = z.iso.datetime({ offset: true })
const label = z.string().min(1).max(160)

/** Identifier of a comparison target: a node, or one workload of a node. */
export const SnapshotTargetIdSchema = z.string().min(1).max(320)

/** One node or workload that the snapshot describes. */
export const SnapshotTargetSchema = z.object({
    id: SnapshotTargetIdSchema,
    kind: z.enum(['node', 'workload']),
    name: label,
    nodeId: z.uuid(),
    nodeName: label,
    workloadId: z.string().min(1).max(200).optional(),
})

/** One exported series. A `null` unit means the unit was unknown, which is different from a unitless value. */
export const SnapshotMetricSchema = z.object({
    targetId: SnapshotTargetIdSchema,
    key: z.string().min(1).max(220),
    label,
    unit: z.string().max(32).nullable(),
    points: z.number().int().nonnegative(),
    gaps: z.number().int().nonnegative(),
    resolutionSeconds: z.number().positive().finite(),
    tier: MonitorTierSchema.optional(),
    firstAt: timestamp.nullable(),
    lastAt: timestamp.nullable(),
})

/** Why a series that was asked for is not part of the snapshot. */
export const SnapshotMissingReasonSchema = z.enum(['not-reported', 'load-failed'])

/** A series that could not be exported. Missing series are listed, never silently left out. */
export const SnapshotMissingMetricSchema = z.object({
    targetId: SnapshotTargetIdSchema,
    key: z.string().min(1).max(220).optional(),
    reason: SnapshotMissingReasonSchema,
})

/** Why no log excerpt is part of the snapshot. Missing logs are never silent. */
export const SnapshotLogReasonSchema = z.enum([
    'not-applicable',
    'excluded',
    'policy',
    'not-cached',
    'host-unavailable',
    'failed',
])

/** Availability of the log excerpt of one target. */
export const SnapshotLogSchema = z.discriminatedUnion('status', [
    z.object({
        status: z.literal('included'),
        targetId: SnapshotTargetIdSchema,
        file: z.string().min(1).max(MAX_PATH_LENGTH),
        bytes: z.number().int().nonnegative(),
    }),
    z.object({
        status: z.literal('unavailable'),
        targetId: SnapshotTargetIdSchema,
        reason: SnapshotLogReasonSchema,
    }),
])

/** One data file of the archive. The manifest itself is not listed. */
export const SnapshotFileSchema = z.object({
    path: z.string().min(1).max(MAX_PATH_LENGTH).regex(safePath),
    kind: z.enum(['metrics-json', 'metrics-csv', 'log']),
    bytes: z.number().int().nonnegative(),
})

/** Fixed time window of the snapshot with the time zone the exporting person was working in. */
export const SnapshotWindowSchema = z.object({
    from: timestamp,
    to: timestamp,
    timezone: z.string().min(1).max(80),
    utcOffsetMinutes: z.number().int().min(-1440).max(1440),
})

/** Versioned table of contents of an incident snapshot archive. */
export const SnapshotManifestSchema = z
    .object({
        schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION),
        kind: z.literal(SNAPSHOT_KIND),
        generatedAt: timestamp,
        appVersion: z.string().min(1).max(64),
        window: SnapshotWindowSchema,
        targets: z.array(SnapshotTargetSchema).min(1).max(COMPARE_MAX_TARGETS),
        metrics: z.array(SnapshotMetricSchema).max(MAX_METRICS),
        missingMetrics: z.array(SnapshotMissingMetricSchema).max(MAX_METRICS),
        files: z.array(SnapshotFileSchema).max(MAX_FILES),
        logs: z.array(SnapshotLogSchema).max(COMPARE_MAX_TARGETS),
    })
    .superRefine((manifest, context) => {
        if (Date.parse(manifest.window.to) <= Date.parse(manifest.window.from)) {
            context.addIssue({ code: 'custom', path: ['window', 'to'], message: 'The window must end after it starts' })
        }
        const targetIds = new Set(manifest.targets.map(({ id }) => id))
        if (targetIds.size !== manifest.targets.length) {
            context.addIssue({ code: 'custom', path: ['targets'], message: 'Target ids must be unique' })
        }
        const filePaths = new Set(manifest.files.map(({ path }) => path))
        if (filePaths.size !== manifest.files.length) {
            context.addIssue({ code: 'custom', path: ['files'], message: 'File paths must be unique' })
        }
        manifest.metrics.forEach(({ targetId }, index) => {
            if (!targetIds.has(targetId)) {
                context.addIssue({ code: 'custom', path: ['metrics', index, 'targetId'], message: 'Unknown target' })
            }
        })
        manifest.missingMetrics.forEach(({ targetId }, index) => {
            if (!targetIds.has(targetId)) {
                context.addIssue({
                    code: 'custom',
                    path: ['missingMetrics', index, 'targetId'],
                    message: 'Unknown target',
                })
            }
        })
        manifest.logs.forEach((entry, index) => {
            if (!targetIds.has(entry.targetId)) {
                context.addIssue({ code: 'custom', path: ['logs', index, 'targetId'], message: 'Unknown target' })
            }
            if (entry.status === 'included' && !filePaths.has(entry.file)) {
                context.addIssue({ code: 'custom', path: ['logs', index, 'file'], message: 'Log file is not listed' })
            }
        })
    })

export type SnapshotTarget = z.infer<typeof SnapshotTargetSchema>
export type SnapshotMetric = z.infer<typeof SnapshotMetricSchema>
export type SnapshotMissingMetric = z.infer<typeof SnapshotMissingMetricSchema>
export type SnapshotLogReason = z.infer<typeof SnapshotLogReasonSchema>
export type SnapshotLog = z.infer<typeof SnapshotLogSchema>
export type SnapshotFile = z.infer<typeof SnapshotFileSchema>
export type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>

/**
 * Validates a manifest read from an archive or built for one. Readers must reject a manifest whose
 * `schemaVersion` they do not know instead of guessing.
 * @param value Parsed JSON of `manifest.json`.
 * @returns The manifest when it is valid.
 * @throws ZodError when the value does not match the current schema version.
 */
export function parseSnapshotManifest(value: unknown): SnapshotManifest {
    return SnapshotManifestSchema.parse(value)
}

/**
 * Builds the stable identifier of a comparison target. Node targets use the node id; workload targets append
 * the workload id after a tilde, which neither a UUID nor a workload id can contain.
 * @param nodeId Id of the node.
 * @param workloadId Id of the workload on that node, when the target is a workload.
 */
export function compareTargetId(nodeId: string, workloadId?: string): string {
    return workloadId ? `${nodeId}~${workloadId}` : nodeId
}
