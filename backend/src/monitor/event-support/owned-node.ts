import { NotFoundException } from '@nestjs/common'
import type { Pool } from 'pg'

type Database = Pick<Pool, 'query'>

/** The identity of a node of the account. */
export type OwnedNodeRef = { id: string; name: string }

/**
 * Loads a node of the account.
 * @param db Pool or client.
 * @param userId Owner account.
 * @param nodeId Node id.
 * @throws NotFoundException When the node does not exist or belongs to another account.
 */
export async function requireOwnedNode(db: Database, userId: string, nodeId: string): Promise<OwnedNodeRef> {
    const { rows } = await db.query<OwnedNodeRef>('SELECT id, name FROM monitor_node WHERE id=$1 AND user_id=$2', [
        nodeId,
        userId,
    ])
    const node = rows[0]
    if (!node) throw new NotFoundException('Node not found')
    return node
}
