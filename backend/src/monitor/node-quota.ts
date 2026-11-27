import { Injectable, type OnModuleInit } from '@nestjs/common'
import { DatabaseService } from '../database/database.service.js'

/**
 * Quota routing only. Sample ingestion verifies the credential in the same
 * PostgreSQL transaction as the write, including after another replica revokes it.
 */
@Injectable()
export class NodeQuota implements OnModuleInit {
    private readonly known = new Map<string, string>()
    private readonly intervals = new Map<string, number | null>()
    constructor(private readonly database: DatabaseService) {}

    async onModuleInit() {
        const result = await this.database.pool.query('SELECT id, token_hash, refresh_interval_ms FROM monitor_node')
        for (const row of result.rows) this.remember(row.token_hash, row.id, row.refresh_interval_ms ?? null)
    }

    principal(digest: string) {
        return this.known.get(digest)
    }

    intervalForNode(nodeId: string): number | null {
        return this.intervals.get(nodeId) ?? null
    }

    fastestInterval(): number | null {
        let fastest: number | null = null
        for (const interval of this.intervals.values()) {
            if (interval != null && (fastest === null || interval < fastest)) fastest = interval
        }
        return fastest
    }

    setInterval(nodeId: string, refreshIntervalMs: number | null) {
        this.intervals.set(nodeId, refreshIntervalMs)
    }

    remember(digest: string, nodeId: string, refreshIntervalMs?: number | null) {
        this.known.set(digest, nodeId)
        if (refreshIntervalMs !== undefined) this.intervals.set(nodeId, refreshIntervalMs)
    }

    forget(digest: string, nodeId?: string) {
        const resolved = nodeId ?? this.known.get(digest)
        this.known.delete(digest)
        if (resolved) this.intervals.delete(resolved)
    }
}
