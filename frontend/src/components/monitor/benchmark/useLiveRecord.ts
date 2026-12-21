import { useMemo, useState } from 'react'
import type { BenchmarkLive, BenchmarkRun } from '@fullstack-starter/shared'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { runModeOf } from './benchmark-modes'
import { liveRecordForRun, liveRecordOf, liveRecordStale } from './live-record'

/** The live record of the active run, and whether the agent stopped refreshing it. */
export type LiveRecordView = { record: BenchmarkLive | undefined; stale: boolean }

type Seen = { key: string | undefined; at: number }

/**
 * The live record the agent publishes in the `benchmark` section while a stress test measures. Only the record of the
 * active run counts. It counts as stale when it did not change for a while, measured on this clock from the moment
 * the change was seen.
 * @param section The `benchmark` section of the node.
 * @param run The active run.
 * @param nowMs The current time.
 */
export function useLiveRecord(section: NodeSection | undefined, run: BenchmarkRun, nowMs: number): LiveRecordView {
    const mode = runModeOf(run)
    const record = useMemo(() => liveRecordForRun(liveRecordOf(section), run.id, mode), [section, run.id, mode])
    const key = record ? `${record.runId}:${record.updatedAt}` : undefined
    const [seen, setSeen] = useState<Seen>({ key, at: nowMs })
    if (seen.key !== key) setSeen({ key, at: nowMs })
    const stale = record !== undefined && seen.key === key && liveRecordStale(seen.at, nowMs)
    return { record, stale }
}
