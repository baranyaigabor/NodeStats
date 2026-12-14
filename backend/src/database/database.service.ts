import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { runMigrations } from './migrations.js'
import * as schema from './database.schema.js'

/** Owns the Postgres pool. An error on an idle client is logged and the pool replaces the client. */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(DatabaseService.name)
    public readonly pool: Pool
    public readonly db

    constructor() {
        this.pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            options: '-c search_path=public',
            connectionTimeoutMillis: 5000,
            query_timeout: 10000,
        })

        this.pool.on('error', (error) => this.logger.warn(`Idle database client error: ${error.message}`))
        this.db = drizzle(this.pool, { schema })
    }

    async onModuleInit() {
        if (process.env.RUN_DATABASE_MIGRATIONS === 'true') await runMigrations(this.pool)
    }

    async onModuleDestroy() {
        await this.pool.end()
    }
}
