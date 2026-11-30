import {
    Controller,
    Delete,
    Get,
    Header,
    Headers,
    NotFoundException,
    Param,
    ParseUUIDPipe,
    Post,
    UnauthorizedException,
} from '@nestjs/common'
import { AllowAnonymous, Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { randomBytes } from 'node:crypto'
import { prometheusSnapshot, type MonitorMetric } from '@fullstack-starter/shared'
import { DatabaseService } from '../database/database.service.js'
import { hashSecret } from './credential.js'

@Controller('monitor')
export class MetricsExportController {
    constructor(private readonly database: DatabaseService) {}

    private async updateCredential(owner: string, node: string, hash: string | null) {
        const result = await this.database.pool.query(
            'UPDATE monitor_node SET metrics_read_hash=$3 WHERE user_id=$1 AND id=$2',
            [owner, node, hash],
        )
        if (!result.rowCount) throw new NotFoundException('Node not found')
    }

    @Post('nodes/:id/metrics-token')
    @Header('Cache-Control', 'no-store')
    async issue(@Session() session: UserSession, @Param('id', ParseUUIDPipe) node: string) {
        const token = 'nsm_' + randomBytes(32).toString('hex')
        await this.updateCredential(session.user.id, node, hashSecret(token))
        return { token }
    }

    @Delete('nodes/:id/metrics-token')
    async revoke(@Session() session: UserSession, @Param('id', ParseUUIDPipe) node: string) {
        await this.updateCredential(session.user.id, node, null)
        return { ok: true }
    }

    @AllowAnonymous()
    @Get('metrics')
    @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
    @Header('Cache-Control', 'no-store')
    async scrape(@Headers('authorization') authorization?: string) {
        const token = authorization?.match(/^Bearer (nsm_[a-f0-9]{64})$/)?.[1]
        if (!token) throw new UnauthorizedException()
        const result = await this.database.pool.query<{ metrics: MonitorMetric[]; sample_at: Date | null }>(
            'SELECT metrics,sample_at FROM monitor_node WHERE metrics_read_hash=$1',
            [hashSecret(token)],
        )
        const node = result.rows[0]
        if (!node) throw new UnauthorizedException()
        return prometheusSnapshot(node.metrics, node.sample_at)
    }
}
