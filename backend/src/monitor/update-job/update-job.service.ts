import { Injectable, NotFoundException } from '@nestjs/common'
import type { UpdateJobView } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { UPDATE_COMMAND_KIND, toUpdateJobStatus, type UpdateCommandRow } from './update-job-status.js'

type LatestRow = { [Column in keyof UpdateCommandRow]: UpdateCommandRow[Column] | null }

/** Reads the most recent remote update of a node from the stored control commands. */
@Injectable()
export class UpdateJobService {
    constructor(private readonly database: DatabaseService) {}

    /**
     * The latest update job of a node of the account, or `null` when none ever ran.
     * @throws NotFoundException when the account has no such node.
     */
    async latest(userId: string, nodeId: string): Promise<UpdateJobView> {
        const { rows } = await this.database.pool.query<LatestRow>(
            `SELECT c.id, c.args, c.state, c.failure_code AS "failureCode", c.result, c.created_at AS "createdAt",
                    c.expires_at AS "expiresAt", c.timeout_at AS "timeoutAt", c.finished_at AS "finishedAt"
             FROM monitor_node n
             LEFT JOIN LATERAL (
                 SELECT * FROM monitor_command
                 WHERE node_id = n.id AND user_id = n.user_id AND kind = $3
                 ORDER BY created_at DESC
                 LIMIT 1
             ) c ON true
             WHERE n.id = $1 AND n.user_id = $2`,
            [nodeId, userId, UPDATE_COMMAND_KIND],
        )
        const [row] = rows
        if (!row) throw new NotFoundException('Node not found')
        return { job: row.id === null ? null : toUpdateJobStatus(row as UpdateCommandRow, new Date()) }
    }
}
