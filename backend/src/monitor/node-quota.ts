import { Injectable, type OnModuleInit } from '@nestjs/common'
import { DatabaseService } from '../database/database.service.js'

/**
 * Quota routing only. Sample ingestion verifies the credential in the same
 * PostgreSQL transaction as the write, including after another replica revokes it.
 */
@Injectable()
export class NodeQuota implements OnModuleInit {
    private readonly known = new Map<string, string>()
    constructor(private readonly database: DatabaseService) {}

    async onModuleInit() {
        const result = await this.database.pool.query('SELECT id, token_hash FROM monitor_node')
        for (const row of result.rows) this.remember(row.token_hash, row.id)
    }

    principal(digest: string) {
        return this.known.get(digest)
    }

    remember(digest: string, nodeId: string) {
        this.known.set(digest, nodeId)
    }

    forget(digest: string) {
        this.known.delete(digest)
    }
}
