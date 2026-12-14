import type { BenchmarkComparable, BenchmarkRun } from '@fullstack-starter/shared'
import type { BenchmarkRunRecord } from './benchmark-lifecycle.js'

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null)

/** The account facing view of a stored run. */
export function toBenchmarkRun(record: BenchmarkRunRecord): BenchmarkRun {
    return {
        id: record.id,
        nodeId: record.nodeId,
        status: record.status,
        testVersion: record.testVersion,
        requestedSettings: record.requestedSettings,
        maxDurationMs: record.maxDurationMs,
        cancelRequested: record.cancelRequestedAt !== null,
        failure: record.failure,
        report: record.report,
        createdAt: record.createdAt.toISOString(),
        startedAt: iso(record.startedAt),
        finishedAt: iso(record.finishedAt),
        leaseUntil: iso(record.leaseUntil),
    }
}

/** A stored run in the shape the comparison reads, with the display name of its node. */
export function toComparable(record: BenchmarkRunRecord, nodeName: string): BenchmarkComparable {
    return {
        id: record.id,
        nodeId: record.nodeId,
        nodeName,
        status: record.status,
        report: record.report,
        finishedAt: iso(record.finishedAt),
    }
}
