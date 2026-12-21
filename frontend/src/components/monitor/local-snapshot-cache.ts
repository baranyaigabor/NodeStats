/**
 * Memory of the latest local snapshot for the desktop workspace. A workspace that was hidden and is shown again, or a
 * reloaded renderer, draws the last sample it knows at once instead of an empty page that waits for the first read.
 * The remembered sample is never claimed to be live: it comes back with the status `starting`, so the page treats it
 * as an observation that is not current until a real read replaces it. Everything here is pure, the storage is passed
 * in.
 * @module
 */
import type { LocalSnapshot } from '@/lib/native/desktop'

/** Key under which the snapshot is kept. */
export const LOCAL_SNAPSHOT_KEY = 'nodestats:local-snapshot'
/** Shortest time between two writes, so a snapshot every second does not rewrite the storage every second. */
export const LOCAL_SNAPSHOT_WRITE_INTERVAL_MS = 10_000

/** The part of the web storage the cache uses. */
export type SnapshotStorage = Pick<Storage, 'getItem' | 'setItem'>

let lastWriteAt = 0

function isSnapshot(value: unknown): value is LocalSnapshot {
    if (typeof value !== 'object' || value === null) return false
    const { node, sample } = value as Partial<LocalSnapshot>
    return (
        typeof node === 'object' &&
        node !== null &&
        typeof sample === 'object' &&
        sample !== null &&
        typeof sample.at === 'string' &&
        Array.isArray(sample.metrics)
    )
}

/**
 * Remembers a snapshot that carries a sample. A snapshot without one is not worth remembering.
 * @param storage Storage to write to, `undefined` where there is none.
 * @param snapshot The snapshot that was just read.
 * @param now Current time in milliseconds.
 */
export function rememberLocalSnapshot(
    storage: SnapshotStorage | undefined,
    snapshot: LocalSnapshot,
    now: number = Date.now(),
): void {
    if (!storage || snapshot.sample.at === null || snapshot.sample.metrics.length === 0) return
    if (now - lastWriteAt < LOCAL_SNAPSHOT_WRITE_INTERVAL_MS) return
    lastWriteAt = now
    try {
        storage.setItem(LOCAL_SNAPSHOT_KEY, JSON.stringify(snapshot))
    } catch {
        lastWriteAt = 0
    }
}

/**
 * Reads the remembered snapshot.
 * @param storage Storage to read from, `undefined` where there is none.
 * @returns The snapshot with the status `starting`, or `undefined` when nothing usable is remembered.
 */
export function recallLocalSnapshot(storage: SnapshotStorage | undefined): LocalSnapshot | undefined {
    if (!storage) return undefined
    try {
        const raw = storage.getItem(LOCAL_SNAPSHOT_KEY)
        if (raw === null) return undefined
        const parsed: unknown = JSON.parse(raw)
        return isSnapshot(parsed) ? { ...parsed, status: 'starting' } : undefined
    } catch {
        return undefined
    }
}

/**
 * Chooses the snapshot to show after a read. An unchanged snapshot keeps the object, which saves a render. A snapshot
 * that has no sample yet, such as one of a collector that just restarted, keeps the last known sample under its own
 * status, so the page does not fall back to waiting for a sample it already has.
 * @param previous Snapshot shown so far.
 * @param next Snapshot that was just read.
 */
export function nextLocalSnapshot(previous: LocalSnapshot | undefined, next: LocalSnapshot): LocalSnapshot {
    if (previous === undefined) return next
    if (next.status === previous.status && next.sample.at === previous.sample.at) return previous
    if (next.sample.at === null && previous.sample.at !== null) return { ...next, sample: previous.sample }
    return next
}

/** Forgets when the cache last wrote, for tests. */
export function resetLocalSnapshotWrites(): void {
    lastWriteAt = 0
}
