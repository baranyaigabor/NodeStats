import { Injectable } from '@nestjs/common'

/** Why a section of a sample was not stored. */
export type SectionDropReason = 'name' | 'size' | 'invalid' | 'status' | 'budget' | 'failed'

/** Most distinct counters kept, so a flood of made up section names cannot grow the map. */
const MAX_COUNTERS = 128

const OVERFLOW_KEY = 'other'

/** Counts the sections that were dropped, per section name and reason. The counters live in memory. */
@Injectable()
export class SectionDrops {
    private readonly counters = new Map<string, number>()

    /**
     * Counts one dropped section.
     *
     * @param section The section name as sent, which may be invalid.
     * @param reason Why it was dropped.
     */
    record(section: string, reason: SectionDropReason): void {
        const key = `${section.slice(0, 32)}:${reason}`
        const known = this.counters.has(key) || this.counters.size < MAX_COUNTERS
        const target = known ? key : `${OVERFLOW_KEY}:${reason}`
        this.counters.set(target, (this.counters.get(target) ?? 0) + 1)
    }

    /** The counters as `section:reason` to count. */
    snapshot(): Record<string, number> {
        return Object.fromEntries(this.counters)
    }
}
