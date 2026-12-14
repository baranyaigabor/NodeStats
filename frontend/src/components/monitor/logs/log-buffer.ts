/**
 * Bounded buffer behind the log view. It keeps the newest entries, holds new entries back while the view is paused
 * and replaces what the hold cannot keep with a skipped marker, and it maintains the filtered list of entries in
 * slices of bounded time, so a big buffer never blocks the page.
 * @module
 */
import { BoundedList } from './bounded-list'
import type { LogEntry, SkippedEntry } from './log-entries'
import type { CompiledLogFilter } from './log-filter'
import { LOG_BUFFER_MAX_ENTRIES, LOG_FILTER_SLICE_MS, LOG_MAX_SOURCES, LOG_PAUSED_MAX_ENTRIES } from './log-limits'

const CLOCK_CHECK_INTERVAL = 64

const SHOW_ALL: CompiledLogFilter = { active: false, matches: () => true }

/** What the view reads. A new snapshot object exists only after the buffer changed. */
export interface LogBufferSnapshot {
    /** Increases with every change. */
    readonly revision: number
    /** The entries that pass the filter, oldest first. */
    readonly visible: readonly LogEntry[]
    /** Lines currently kept, whether the filter shows them or not. */
    readonly lines: number
    /** Lines that skipped markers in the buffer stand for. */
    readonly skippedLines: number
    /** Entries that left the buffer because it is full. */
    readonly evicted: number
    readonly paused: boolean
    /** Entries held back while paused. */
    readonly held: number
    /** Lines the hold dropped because it is full. They return as one marker on resume. */
    readonly heldSkipped: number
    /** Whether the filter has not judged every entry yet. */
    readonly filtering: boolean
    /** Sources seen so far, sorted, at most {@link LOG_MAX_SOURCES}. */
    readonly sources: readonly string[]
}

function countOf(entry: LogEntry): number {
    return entry.kind === 'skipped' ? entry.count : 1
}

/** Mutable buffer of log entries. It is not reactive, the owner publishes a snapshot after changes. */
export class LogBuffer {
    private readonly entries = new BoundedList<LogEntry>(LOG_BUFFER_MAX_ENTRIES)
    private readonly visible = new BoundedList<LogEntry>(LOG_BUFFER_MAX_ENTRIES)
    private readonly held = new BoundedList<LogEntry>(LOG_PAUSED_MAX_ENTRIES)
    private readonly sources = new Set<string>()
    private filter: CompiledLogFilter = SHOW_ALL
    private judged = 0
    private keySeed = 0
    private revision = 0
    private lineCount = 0
    private skippedLineCount = 0
    private evictedCount = 0
    private heldSkippedCount = 0
    private paused = false
    private cached?: LogBufferSnapshot

    /** A key for a new entry. Keys grow with time, so they order entries. */
    nextKey(): number {
        return ++this.keySeed
    }

    /**
     * Adds an entry, or holds it back while paused.
     * @param entry The entry.
     */
    append(entry: LogEntry): void {
        if (this.paused) this.hold(entry)
        else this.commit(entry)
        this.changed()
    }

    /** Holds new entries back until {@link resume}. The entries already shown stay put. */
    pause(): void {
        if (this.paused) return
        this.paused = true
        this.changed()
    }

    /** Shows the entries held back, preceded by a marker for the ones the hold had to drop. */
    resume(): void {
        if (!this.paused) return
        this.paused = false
        if (this.heldSkippedCount > 0) this.commit(this.holdMarker(this.heldSkippedCount))
        for (const entry of this.held.toArray()) this.commit(entry)
        this.held.clear()
        this.heldSkippedCount = 0
        this.changed()
    }

    /** Removes every entry and the hold. The pause setting stays. */
    clear(): void {
        this.entries.clear()
        this.visible.clear()
        this.held.clear()
        this.sources.clear()
        this.judged = 0
        this.lineCount = 0
        this.skippedLineCount = 0
        this.evictedCount = 0
        this.heldSkippedCount = 0
        this.changed()
    }

    /**
     * Replaces the filter. The filtered list is rebuilt by {@link judge}.
     * @param filter The compiled filter.
     */
    setFilter(filter: CompiledLogFilter): void {
        this.filter = filter
        this.visible.clear()
        this.judged = 0
        this.changed()
    }

    /**
     * Lets the filter judge entries it has not seen, for at most one slice of time.
     * @param now Clock in milliseconds.
     * @param sliceMs Longest time to spend.
     * @returns Whether every entry has been judged.
     */
    judge(now: () => number, sliceMs: number = LOG_FILTER_SLICE_MS): boolean {
        const started = now()
        const before = this.judged
        while (this.judged < this.entries.length) {
            const entry = this.entries.at(this.judged)
            if (entry !== undefined && this.filter.matches(entry)) this.visible.push(entry)
            this.judged++
            if (this.judged % CLOCK_CHECK_INTERVAL === 0 && now() - started >= sliceMs) break
        }
        if (this.judged !== before) this.changed()
        return this.judged >= this.entries.length
    }

    /** The current state for the view. The same object is returned until something changes. */
    snapshot(): LogBufferSnapshot {
        if (this.cached?.revision === this.revision) return this.cached
        this.cached = {
            revision: this.revision,
            visible: this.visible.toArray(),
            lines: this.lineCount,
            skippedLines: this.skippedLineCount,
            evicted: this.evictedCount,
            paused: this.paused,
            held: this.held.length,
            heldSkipped: this.heldSkippedCount,
            filtering: this.judged < this.entries.length,
            sources: [...this.sources].sort(),
        }
        return this.cached
    }

    private changed(): void {
        this.revision++
    }

    private holdMarker(count: number): SkippedEntry {
        return { kind: 'skipped', key: this.nextKey(), sequence: 0, count, reason: 'pauseBuffer' }
    }

    private hold(entry: LogEntry): void {
        const dropped = this.held.push(entry)
        if (dropped !== undefined) this.heldSkippedCount += countOf(dropped)
    }

    private commit(entry: LogEntry): void {
        const evicted = this.entries.push(entry)
        this.account(entry, 1)
        if (entry.kind === 'line' && this.sources.size < LOG_MAX_SOURCES) this.sources.add(entry.source)
        if (evicted !== undefined) this.release(evicted)
    }

    private release(evicted: LogEntry): void {
        this.account(evicted, -1)
        this.evictedCount += countOf(evicted)
        if (this.visible.first?.key === evicted.key) this.visible.shift()
        if (this.judged > 0) this.judged--
    }

    private account(entry: LogEntry, direction: 1 | -1): void {
        if (entry.kind === 'line') this.lineCount += direction
        else this.skippedLineCount += direction * entry.count
    }
}
