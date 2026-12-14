import { join } from 'node:path'
import { PORTS } from './config.mjs'
import { mustRun } from './process-tools.mjs'

const POSTGRES_BIN = process.env.PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin'
const DATABASE_NAME = 'nodestats_e2e'
const DATABASE_USER = 'starter'

/**
 * Runs one SQL statement against the bed database.
 *
 * @param {string} statement The statement to run.
 * @returns {string} The unaligned, tuples only output of the statement.
 */
export function sql(statement) {
    return mustRun(join(POSTGRES_BIN, 'psql'), [
        '-h',
        '127.0.0.1',
        '-p',
        String(PORTS.postgres),
        '-U',
        DATABASE_USER,
        '-d',
        DATABASE_NAME,
        '-tAc',
        statement,
    ]).trim()
}
