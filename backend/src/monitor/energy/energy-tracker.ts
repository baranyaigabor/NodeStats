import type { PoolClient } from 'pg'
import {
    addHours,
    firstReadingMs,
    readCursor,
    readStream,
    saveCursor,
    tryLockNode,
    type EnergyCursor,
    type ScannedNode,
} from './energy-store.js'
import { maxGapMs, type IntegrationBaseline } from './energy-integrator.js'
import { expectedUntil, leadingGapMs, replayStream, type Replay } from './energy-replay.js'
import { HourBook } from './hour-book.js'
import { parsePowerMetrics, resolveSource, sourceKindOfUnit } from './power-source.js'

/** Most stored readings one pass reads for one node. A longer backlog is worked off over several passes. */
export const STREAM_LIMIT = 2000

/** Readings newer than this many milliseconds are left for the next pass, so late arrivals are not skipped. */
export const PROCESSING_LAG_MS = 15_000

/** Sampling interval assumed for a node that has none configured, in milliseconds. */
export const DEFAULT_REFRESH_INTERVAL_MS = 2000

/** Shortest spacing of stored raw samples, in milliseconds. A bucket never covers more than its samples times this. */
export const MIN_SAMPLE_SPACING_MS = 1000

async function startCursor(client: PoolClient, node: ScannedNode, upToMs: number): Promise<EnergyCursor | null> {
    const resolved = resolveSource(parsePowerMetrics(node.metrics), node.overrideKey)
    const kind = resolved ? sourceKindOfUnit(resolved.metric.unit) : null
    if (!resolved || !kind) return null
    const firstMs = await firstReadingMs(client, node.id, resolved.metric.key, kind === 'power')
    const startMs = Math.min(firstMs ?? upToMs, upToMs)
    return {
        nodeId: node.id,
        sourceKey: resolved.metric.key,
        kind,
        atMs: startMs - 1,
        value: null,
        expectedUntilMs: startMs,
        trackedFromMs: startMs,
    }
}

function withLeadingEdge(cursor: EnergyCursor, gapMs: number): EnergyCursor {
    return { ...cursor, expectedUntilMs: cursor.expectedUntilMs + gapMs, trackedFromMs: cursor.trackedFromMs + gapMs }
}

function baselineOf(cursor: EnergyCursor): IntegrationBaseline {
    return cursor.value === null ? null : { atMs: cursor.atMs, value: cursor.value }
}

interface PassStart {
    cursor: EnergyCursor
    fresh: boolean
}

async function beginPass(client: PoolClient, node: ScannedNode, upToMs: number): Promise<PassStart | null> {
    const stored = await readCursor(client, node.id)
    if (stored) return { cursor: stored, fresh: false }
    const started = await startCursor(client, node, upToMs)
    return started ? { cursor: started, fresh: true } : null
}

async function persistPass(
    client: PoolClient,
    cursor: EnergyCursor,
    replay: Replay,
    expectedMs: number,
): Promise<void> {
    const book = new HourBook()
    book.addSlices(replay.slices)
    book.addExpected(cursor.expectedUntilMs, expectedMs)
    await addHours(client, cursor.nodeId, book.entries())
    await saveCursor(client, {
        ...cursor,
        atMs: replay.baseline?.atMs ?? Math.max(cursor.atMs, (replay.tierEndMs ?? 0) - 1),
        value: replay.baseline?.value ?? null,
        expectedUntilMs: expectedMs,
    })
}

/**
 * Accounts the readings that arrived since the last pass for one node, in its own transaction scope.
 *
 * The node's energy lock makes the pass exclusive across workers. Hours, expected time and the cursor are written by
 * the caller's transaction, so the pass either happens completely or not at all and running it again adds nothing.
 * The first pass of a node chooses the source with the source rule, starts at the oldest stored reading and works
 * through the hour tier, the minute tier and the raw samples. Later passes continue from the cursor and keep the
 * source that was chosen.
 * @param client Connection inside an open transaction.
 * @param node The node as scanned.
 * @param nowMs Current time in epoch milliseconds.
 * @returns True when the pass stopped at the read limit and more readings are waiting.
 */
export async function trackNode(client: PoolClient, node: ScannedNode, nowMs: number): Promise<boolean> {
    if (!(await tryLockNode(client, node.id))) return false
    const upToMs = nowMs - PROCESSING_LAG_MS
    const start = await beginPass(client, node, upToMs)
    if (!start) return false
    const cadenceMs = Math.max(MIN_SAMPLE_SPACING_MS, node.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS)
    const gapMs = maxGapMs(node.refreshIntervalMs, DEFAULT_REFRESH_INTERVAL_MS)
    const rows = await readStream(client, {
        nodeId: node.id,
        key: start.cursor.sourceKey,
        afterMs: start.cursor.atMs,
        toMs: upToMs,
        includeTiers: start.cursor.kind === 'power',
        limit: STREAM_LIMIT,
    })
    const cursor = start.fresh ? withLeadingEdge(start.cursor, leadingGapMs(rows[0], cadenceMs)) : start.cursor
    const replay = replayStream({ kind: cursor.kind, baseline: baselineOf(cursor), rows, cadenceMs, gapMs })
    const exhausted = rows.length < STREAM_LIMIT
    const expectedMs = expectedUntil({
        previousMs: cursor.expectedUntilMs,
        baseline: replay.baseline,
        tierEndMs: replay.tierEndMs,
        exhausted,
        upToMs,
        gapMs,
    })
    await persistPass(client, cursor, replay, expectedMs)
    return !exhausted
}
