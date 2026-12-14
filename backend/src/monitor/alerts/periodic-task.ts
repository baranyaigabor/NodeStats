import { Logger } from '@nestjs/common'

/**
 * Runs an asynchronous job repeatedly without overlapping runs. The next run starts a fixed delay after the previous
 * one finished, so a slow pass never piles up work. Failures are logged without their payload and the loop continues.
 */
export class PeriodicTask {
    private timer?: NodeJS.Timeout
    private stopped = true

    constructor(
        private readonly name: string,
        private readonly intervalMs: number,
        private readonly job: () => Promise<void>,
        private readonly logger: Logger,
    ) {}

    /** Starts the loop. Calling it again while running has no effect. */
    start(): void {
        if (!this.stopped) return
        this.stopped = false
        void this.run()
    }

    /** Stops the loop. A run that is already in flight finishes on its own. */
    stop(): void {
        this.stopped = true
        clearTimeout(this.timer)
    }

    private async run(): Promise<void> {
        try {
            await this.job()
        } catch (error) {
            if (!this.stopped)
                this.logger.warn(this.name + ' will retry. ' + (error instanceof Error ? error.message : ''))
        } finally {
            if (!this.stopped) this.timer = setTimeout(() => void this.run(), this.intervalMs).unref()
        }
    }
}
