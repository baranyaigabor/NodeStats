import type { Pool, PoolClient } from 'pg'

/** Either the pool or a client that already holds a transaction. */
export type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

/**
 * Runs the work in one transaction on a dedicated connection and rolls it back when the work throws.
 *
 * @param pool The pool to take the connection from.
 * @param work The work to run with the connection.
 * @returns What the work returned.
 */
export async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        const result = await work(client)
        await client.query('COMMIT')
        return result
    } catch (error) {
        await client.query('ROLLBACK')
        throw error
    } finally {
        client.release()
    }
}
