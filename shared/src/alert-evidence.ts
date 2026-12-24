import { z } from 'zod'

/** Key inside `monitor_alert_event.data` where structured firing evidence is nested. */
export const ALERT_EVIDENCE_DATA_KEY = 'evidence'

/** Maximum number of top processes attached to one firing alert event. */
export const ALERT_EVIDENCE_MAX_PROCESSES = 3

/** Maximum number of recent changes attached to one firing alert event. */
export const ALERT_EVIDENCE_MAX_CHANGES = 3

/** Maximum age (ms) of process data used for non-offline alerts. */
export const ALERT_EVIDENCE_PROCESS_WINDOW_MS = 60_000

/** Lookback window (ms) for recent changes preceding a firing alert. */
export const ALERT_EVIDENCE_CHANGE_WINDOW_MS = 30 * 60_000

/** Maximum character length of a process/app name inside alert evidence. */
export const ALERT_EVIDENCE_NAME_MAX_LEN = 120

/** Maximum character length of a change subject inside alert evidence. */
export const ALERT_EVIDENCE_SUBJECT_MAX_LEN = 256

/** Maximum character length of a change summary inside alert evidence. */
export const ALERT_EVIDENCE_SUMMARY_MAX_LEN = 240

/** Resource axes used to rank top processes for alert evidence. */
export const ALERT_EVIDENCE_RESOURCES = ['cpu', 'memory', 'disk', 'network'] as const
export const AlertEvidenceResourceSchema = z.enum(ALERT_EVIDENCE_RESOURCES)
export type AlertEvidenceResource = z.infer<typeof AlertEvidenceResourceSchema>

/** Kinds of recent node changes captured in alert evidence. */
export const ALERT_EVIDENCE_CHANGE_KINDS = ['drift', 'containerRestart', 'command', 'cleanup', 'uptimeFailure'] as const
export const AlertEvidenceChangeKindSchema = z.enum(ALERT_EVIDENCE_CHANGE_KINDS)
export type AlertEvidenceChangeKind = z.infer<typeof AlertEvidenceChangeKindSchema>

/**
 * Privacy-safe snapshot of one busy process/app included in firing alert evidence.
 * Command lines, executable paths, PIDs, and usernames are never part of this schema.
 */
export const AlertEvidenceProcessSchema = z.object({
    name: z.string().min(1).max(ALERT_EVIDENCE_NAME_MAX_LEN),
    cpuPercent: z.number().finite().min(0),
    memoryBytes: z.number().int().min(0),
    diskBytes: z.number().int().min(0),
    networkBytes: z.number().int().min(0),
    instances: z.number().int().min(1).optional(),
})
export type AlertEvidenceProcess = z.infer<typeof AlertEvidenceProcessSchema>

/** One notable change observed on the same node within 30 minutes before a firing alert. */
export const AlertEvidenceChangeSchema = z.object({
    kind: AlertEvidenceChangeKindSchema,
    at: z.iso.datetime({ offset: true }),
    summary: z.string().min(1).max(ALERT_EVIDENCE_SUMMARY_MAX_LEN),
    subject: z.string().min(1).max(ALERT_EVIDENCE_SUBJECT_MAX_LEN).optional(),
})
export type AlertEvidenceChange = z.infer<typeof AlertEvidenceChangeSchema>

/**
 * Structured evidence attached under `monitor_alert_event.data.evidence` when a host or
 * process rule transitions into `firing`.
 */
export const AlertEvidenceSchema = z.object({
    kind: z.literal('evidence'),
    collectedAt: z.iso.datetime({ offset: true }),
    resource: AlertEvidenceResourceSchema,
    staleAgeSeconds: z.number().int().min(0).optional(),
    topProcesses: z.array(AlertEvidenceProcessSchema).max(ALERT_EVIDENCE_MAX_PROCESSES),
    recentChanges: z.array(AlertEvidenceChangeSchema).max(ALERT_EVIDENCE_MAX_CHANGES),
})
export type AlertEvidence = z.infer<typeof AlertEvidenceSchema>

/**
 * Extracts and validates nested firing evidence from an alert event's `data` object.
 * Returns `null` when absent, malformed, or not matching `AlertEvidenceSchema`.
 */
export function extractAlertEvidence(data: Record<string, unknown> | null | undefined): AlertEvidence | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const raw = data[ALERT_EVIDENCE_DATA_KEY]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const parsed = AlertEvidenceSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
}

/** Leading words of the two likely-cause lines. Facts close in time, never "caused by". */
export const ALERT_EVIDENCE_TOP_LABEL = 'Top:'
export const ALERT_EVIDENCE_BEFORE_LABEL = 'Shortly before:'

/**
 * Returns a copy of event `data` without `evidence`, or `undefined` when nothing else remains. Other top-level keys
 * (such as memory-growth metadata or the watched process of a process rule) are kept.
 */
export function withoutAlertEvidence(
    data: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
    if (!data) return undefined
    const rest: Record<string, unknown> = { ...data }
    delete rest[ALERT_EVIDENCE_DATA_KEY]
    return Object.keys(rest).length ? rest : undefined
}

/**
 * Returns a new event `data` object carrying `evidence` under `data.evidence` without
 * disturbing any existing top-level keys (such as memory-growth metadata).
 */
export function attachAlertEvidence(
    existingData: Record<string, unknown> | null | undefined,
    evidence: AlertEvidence,
): Record<string, unknown> {
    return { ...(existingData ?? {}), [ALERT_EVIDENCE_DATA_KEY]: evidence }
}
