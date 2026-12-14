import { Injectable } from '@nestjs/common'
import { AlertOverviewService } from '../alerts/alert-overview.service.js'
import { MonitorService } from '../monitor.service.js'
import type { FeedReading, FeedSourceNode } from './summary-feed-projection.js'

/** Reads the state of an account for the summary feed from the summary API and the alert engine. */
@Injectable()
export class SummaryFeedSource {
    constructor(
        private readonly monitor: MonitorService,
        private readonly alerts: AlertOverviewService,
    ) {}

    /**
     * Reads the nodes and the firing alerts of an account.
     *
     * @param accountId Owner account. Every query is bound to it, so one account never sees another one's nodes.
     * @returns The current state of the account.
     */
    async read(accountId: string): Promise<FeedReading> {
        const [tree, firing] = await Promise.all([this.monitor.tree(accountId, true), this.alerts.firing(accountId)])
        return { at: Date.now(), nodes: tree.nodes as FeedSourceNode[], alerts: firing }
    }
}
