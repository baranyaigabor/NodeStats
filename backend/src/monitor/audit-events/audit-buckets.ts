import {
    AUDIT_RETENTION_DAYS,
    AuthEventEntrySchema,
    type AuditCoverage,
    type AuthEventsSection,
    type SectionStatus,
} from '@fullstack-starter/shared'

/** One counter ready to be stored. The count is absolute: the agent reports the total of a bucket, never an increment. */
export type AuditBucketRow = {
    bucketStart: Date
    kind: string
    service: string
    count: number
}

/** The buckets of one delivery and how many entries had to be dropped. */
export type AuditBuckets = {
    rows: AuditBucketRow[]
    bucketSeconds: number
    rejected: number
}

/** The audit sources of one node as the latest delivery reported them. */
export type AuditStateRow = {
    coverage: AuditCoverage | null
    eventsStatus: SectionStatus
    eventsReason: string | null
    journalStatus: SectionStatus | null
    authlogStatus: SectionStatus | null
    eventlogStatus: SectionStatus | null
    unifiedlogStatus: SectionStatus | null
    lastOkAt: Date | null
    bucketSeconds: number | null
    eventsDropped: number
    sessionsStatus: SectionStatus | null
    sessionsSource: string | null
    sessionsTotal: number | null
    sessionsRemote: number | null
}

const MS_PER_SECOND = 1000
const MS_PER_DAY = 86_400_000
const FUTURE_TOLERANCE_MS = 3_600_000
const DEFAULT_BUCKET_SECONDS = 300

function keyOf(row: AuditBucketRow): string {
    return [row.bucketStart.getTime(), row.kind, row.service].join('|')
}

/**
 * Reads the counters of a delivery. Entries that are malformed, older than the retention or further in the future than
 * the clock skew allows are dropped. Starts are aligned to the bucket width, and repeated entries of one bucket keep the
 * highest count, which is what the idempotent upsert does as well.
 * @param section Validated section.
 * @param receivedAt Server receive time.
 */
export function readBuckets(section: AuthEventsSection, receivedAt: Date): AuditBuckets {
    const bucketSeconds = section.bucketSeconds ?? DEFAULT_BUCKET_SECONDS
    const width = bucketSeconds * MS_PER_SECOND
    const oldest = receivedAt.getTime() - AUDIT_RETENTION_DAYS * MS_PER_DAY
    const newest = receivedAt.getTime() + FUTURE_TOLERANCE_MS
    const merged = new Map<string, AuditBucketRow>()
    let rejected = 0
    for (const entry of section.events ?? []) {
        const parsed = AuthEventEntrySchema.safeParse(entry)
        const start = parsed.success ? Math.floor(Date.parse(parsed.data.bucketStart) / width) * width : Number.NaN
        if (!parsed.success || Number.isNaN(start) || start < oldest || start > newest) {
            rejected += 1
            continue
        }
        const row = {
            bucketStart: new Date(start),
            kind: parsed.data.kind,
            service: parsed.data.service ?? '',
            count: parsed.data.count,
        }
        const known = merged.get(keyOf(row))
        if (!known || known.count < row.count) merged.set(keyOf(row), row)
    }
    return { rows: [...merged.values()], bucketSeconds, rejected }
}

/**
 * Reads the source and coverage metadata of a delivery. The names, addresses and session details of an administrator
 * who opted in to sources never reach this point, because the section schema does not declare them.
 * @param section Validated section.
 */
export function readState(section: AuthEventsSection): AuditStateRow {
    const remote = section.sessions?.items?.filter((item) => item.remote === true).length
    return {
        coverage: section.coverage ?? null,
        eventsStatus: section.eventsStatus ?? section.status ?? 'unknown',
        eventsReason: section.eventsReason ?? null,
        journalStatus: section.sourceStatus?.journal ?? null,
        authlogStatus: section.sourceStatus?.authlog ?? null,
        eventlogStatus: section.sourceStatus?.eventlog ?? null,
        unifiedlogStatus: section.sourceStatus?.unifiedlog ?? null,
        lastOkAt: section.lastOkAt ? new Date(section.lastOkAt) : null,
        bucketSeconds: section.bucketSeconds ?? null,
        eventsDropped: section.eventsDropped ?? 0,
        sessionsStatus: section.sessions?.status ?? null,
        sessionsSource: section.sessions?.source ?? null,
        sessionsTotal: section.sessions?.total ?? null,
        sessionsRemote: remote ?? null,
    }
}

/**
 * Combines a delivery with the stored state. A delivery that is not current only changes the status, the reason of the
 * status and the coverage it names, so an old report is never replaced by a gap. The reason always belongs to the
 * status of the delivery that carries it, so a delivery without a reason clears the stored one.
 * @param previous Stored state, or null before the first delivery.
 * @param incoming State read from the delivery.
 * @param current Whether the section carries a fresh value.
 */
export function mergeState(previous: AuditStateRow | null, incoming: AuditStateRow, current: boolean): AuditStateRow {
    if (current || previous === null) return incoming
    return {
        ...previous,
        coverage: incoming.coverage ?? previous.coverage,
        eventsStatus: incoming.eventsStatus,
        eventsReason: incoming.eventsReason,
        journalStatus: incoming.journalStatus ?? previous.journalStatus,
        authlogStatus: incoming.authlogStatus ?? previous.authlogStatus,
        eventlogStatus: incoming.eventlogStatus ?? previous.eventlogStatus,
        unifiedlogStatus: incoming.unifiedlogStatus ?? previous.unifiedlogStatus,
    }
}
