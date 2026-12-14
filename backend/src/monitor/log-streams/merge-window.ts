/** A line waiting in the merge window. */
export type HeldRecord = {
    source: string
    timestamp: string
    timestampMs: number
    text: string
    seq?: number
    stream?: 'stdout' | 'stderr'
    truncated: boolean
    arrivedAt: number
    order: number
}

/** What one release produced: lines in their final order and how many lines came too late to be placed. */
export type Release = { records: HeldRecord[]; late: Map<string, number> }

function compareStrings(left: string, right: string): number {
    if (left === right) return 0
    return left < right ? -1 : 1
}

/**
 * Total order of the merged stream: timestamp, then source name, then the counter of the source, then arrival.
 * The same lines always merge to the same order, whatever the order they arrived in.
 */
export function compareRecords(left: HeldRecord, right: HeldRecord): number {
    if (left.timestampMs !== right.timestampMs) return left.timestampMs - right.timestampMs
    const bySource = compareStrings(left.source, right.source)
    if (bySource !== 0) return bySource
    if (left.seq !== undefined && right.seq !== undefined && left.seq !== right.seq) return left.seq - right.seq
    return left.order - right.order
}

/**
 * Merges the lines of several sources into one ordered stream. A line waits for `windowMs` after it arrived,
 * so a slower source can still place its earlier lines before it. When lines are released, every held line that
 * sorts before the latest due one is released with it. A line that arrives after a later line was already
 * released cannot be placed any more: it is skipped and counted, never reordered silently.
 */
export class MergeWindow {
    private held: HeldRecord[] = []
    private watermark: HeldRecord | undefined

    constructor(
        private readonly windowMs: number,
        private readonly maxRecords: number,
    ) {}

    /** Number of lines currently held. */
    get size(): number {
        return this.held.length
    }

    /**
     * Holds one line.
     *
     * @param record The line.
     * @returns `false` when the window is full and the line was skipped.
     */
    push(record: HeldRecord): boolean {
        if (this.held.length >= this.maxRecords) return false
        this.held.push(record)
        return true
    }

    /**
     * Releases the lines that waited long enough.
     *
     * @param now The current time in epoch milliseconds.
     * @returns The lines in order, and the number of late lines per source.
     */
    release(now: number): Release {
        const due = this.held.filter((record) => record.arrivedAt + this.windowMs <= now)
        if (due.length === 0) return { records: [], late: new Map() }
        const newest = due.reduce((latest, record) => (compareRecords(record, latest) > 0 ? record : latest))
        return this.take((record) => compareRecords(record, newest) <= 0)
    }

    /**
     * Releases everything that is held, whatever its age.
     *
     * @returns The lines in order, and the number of late lines per source.
     */
    flush(): Release {
        return this.take(() => true)
    }

    private take(selected: (record: HeldRecord) => boolean): Release {
        const taken = this.held.filter(selected).sort(compareRecords)
        this.held = this.held.filter((record) => !selected(record))
        const records: HeldRecord[] = []
        const late = new Map<string, number>()
        for (const record of taken) {
            if (this.watermark && compareRecords(record, this.watermark) < 0) {
                late.set(record.source, (late.get(record.source) ?? 0) + 1)
                continue
            }
            this.watermark = record
            records.push(record)
        }
        return { records, late }
    }
}
