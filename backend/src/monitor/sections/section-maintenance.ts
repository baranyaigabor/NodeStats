import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { SectionStore } from './section-store.js'

/** Time between two retention passes over the stored sections. */
export const SECTION_PURGE_INTERVAL_MS = 300_000

/** Most statements one pass runs, so a backlog is worked off over several passes. */
const MAX_BATCHES_PER_PASS = 20

/** Deletes sections that were not received again within their retention window. */
@Injectable()
export class SectionMaintenance implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(SectionMaintenance.name)
    private timer?: NodeJS.Timeout
    private running = false

    constructor(private readonly store: SectionStore) {}

    onModuleInit(): void {
        this.timer = setInterval(() => void this.run(), SECTION_PURGE_INTERVAL_MS).unref()
    }

    onModuleDestroy(): void {
        clearInterval(this.timer)
    }

    /**
     * One retention pass. Never throws.
     *
     * @param now The reference time.
     * @returns The number of deleted sections.
     */
    async run(now = new Date()): Promise<number> {
        if (this.running) return 0
        this.running = true
        let total = 0
        try {
            for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch++) {
                const deleted = await this.store.purgeExpired(now)
                total += deleted
                if (deleted === 0) break
            }
        } catch (error) {
            this.logger.warn(`Section retention failed: ${error instanceof Error ? error.message : 'unknown error'}`)
        } finally {
            this.running = false
        }
        return total
    }
}
