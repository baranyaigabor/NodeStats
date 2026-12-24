import { BadRequestException, Injectable } from '@nestjs/common'
import {
    PROCESS_HISTORY_MAX_DAYS,
    summarizeProcessHistoryBuckets,
    type ProcessHistoryQuery,
    type ProcessHistoryResponse,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { ProcessHistoryStore } from './process-history.store.js'

const MAX_WINDOW_MS = PROCESS_HISTORY_MAX_DAYS * 86_400_000

/** Account-scoped read service for per-node stored process history. */
@Injectable()
export class ProcessHistoryService {
    constructor(
        private readonly database: DatabaseService,
        private readonly store: ProcessHistoryStore,
    ) {}

    /**
     * Returns top processes in `[from, to]` and, when `name` is supplied, the minute-by-minute series
     * for that app/process name (explicitly marking absent minutes as `present: false`).
     */
    async history(userId: string, nodeId: string, query: ProcessHistoryQuery): Promise<ProcessHistoryResponse> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const from = new Date(query.from)
        const to = new Date(query.to)
        const fromMs = from.getTime()
        const toMs = to.getTime()
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
            throw new BadRequestException('Invalid time range: "to" must be after "from"')
        }
        if (toMs - fromMs > MAX_WINDOW_MS) {
            throw new BadRequestException(`Time range cannot exceed ${PROCESS_HISTORY_MAX_DAYS} days`)
        }
        const buckets = await this.store.readBuckets(this.database.pool, nodeId, from, to)
        return summarizeProcessHistoryBuckets(buckets, {
            fromMs,
            toMs,
            name: query.name,
            limit: query.limit,
        })
    }
}
