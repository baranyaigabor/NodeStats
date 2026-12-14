import { randomBytes, randomUUID } from 'node:crypto'
import {
    BadRequestException,
    ConflictException,
    GoneException,
    HttpException,
    HttpStatus,
    Injectable,
    NotFoundException,
} from '@nestjs/common'
import type { PoolClient } from 'pg'
import {
    ENROLLMENT_MAX_PENDING,
    enrollmentPlatformMatches,
    type Enrollment,
    type EnrollmentCreate,
    type EnrollmentCreated,
    type EnrollmentList,
    type EnrollmentPlatform,
    type EnrollmentRedeem,
    type EnrollmentRedeemResult,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { RateLimitService } from '../../rate-limit/rate-limit.service.js'
import { deviceCredentialFor, hashSecret } from '../credential.js'
import { MonitorService } from '../monitor.service.js'
import { NodeQuota } from '../node-quota.js'
import {
    ENROLLMENT_PRUNE_BATCH,
    ENROLLMENT_REDEEM_ATTEMPTS_PER_WINDOW,
    ENROLLMENT_RETAIN_CLOSED_MS,
    enrollmentPolicyFromEnvironment,
    resolveTtlMinutes,
} from './enrollment-policy.js'
import { enrollmentTokenHash, issueEnrollmentToken } from './enrollment-token.js'

const SECRET_ENTROPY_BYTES = 32

/** The one answer for every token that cannot be redeemed, so a caller cannot tell the reasons apart. */
export const ENROLLMENT_REJECTED_MESSAGE = 'The enrollment token is invalid or has expired'

type EnrollmentRow = {
    id: string
    label: string | null
    platform: EnrollmentPlatform | null
    createdAt: Date
    expiresAt: Date
}

type RedeemableRow = { id: string; platform: EnrollmentPlatform | null }

function toEnrollment(row: EnrollmentRow): Enrollment {
    return {
        id: row.id,
        label: row.label,
        platform: row.platform,
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
    }
}

/**
 * Dashboard driven enrollment. An account creates short lived, single use tokens, an installer redeems one for a
 * device credential in the same format the pairing flow issues. Tokens are stored as hashes and shown once.
 */
@Injectable()
export class EnrollmentService {
    private readonly policy = enrollmentPolicyFromEnvironment(process.env)

    constructor(
        private readonly database: DatabaseService,
        private readonly monitor: MonitorService,
        private readonly nodeQuota: NodeQuota,
        private readonly rateLimit: RateLimitService,
    ) {}

    /**
     * Creates an enrollment for the account and returns its token, which cannot be read again.
     * @throws ConflictException when the account already holds the maximum number of pending enrollments.
     * @throws BadRequestException when the requested lifetime exceeds the configured maximum.
     */
    async create(user: string, input: EnrollmentCreate): Promise<EnrollmentCreated> {
        const ttlMinutes = this.ttlMinutes(input.ttlMinutes)
        const { token, tokenHash } = issueEnrollmentToken()
        const created = await this.monitor.editTree(user, async (client) => {
            await this.pruneClosed(client, user)
            if ((await this.pendingCount(client, user)) >= ENROLLMENT_MAX_PENDING) {
                throw new ConflictException('Revoke a pending enrollment before creating another one')
            }
            const {
                rows: [row],
            } = await client.query<EnrollmentRow>(
                `INSERT INTO monitor_enrollment(id,user_id,token_hash,label,platform,expires_at)
                 VALUES ($1,$2,$3,$4,$5,now() + $6 * interval '1 minute')
                 RETURNING id,label,platform,created_at AS "createdAt",expires_at AS "expiresAt"`,
                [randomUUID(), user, tokenHash, input.label ?? null, input.platform ?? null, ttlMinutes],
            )
            return row
        })
        return { ...toEnrollment(created), token }
    }

    /** Lists the enrollments of the account that can still be redeemed, newest first. */
    async list(user: string): Promise<EnrollmentList> {
        const { rows } = await this.database.pool.query<EnrollmentRow>(
            `SELECT id,label,platform,created_at AS "createdAt",expires_at AS "expiresAt"
             FROM monitor_enrollment
             WHERE user_id=$1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
             ORDER BY created_at DESC
             LIMIT $2`,
            [user, ENROLLMENT_MAX_PENDING],
        )
        return { enrollments: rows.map(toEnrollment) }
    }

    /**
     * Revokes a pending enrollment of the account. Revoking an already revoked one succeeds again.
     * @throws NotFoundException when the account has no such enrollment.
     * @throws ConflictException when the enrollment has already been redeemed.
     */
    async revoke(user: string, id: string): Promise<{ ok: true }> {
        await this.monitor.editTree(user, async (client) => {
            const {
                rows: [row],
            } = await client.query<{ redeemedAt: Date | null; revokedAt: Date | null }>(
                `SELECT redeemed_at AS "redeemedAt", revoked_at AS "revokedAt"
                 FROM monitor_enrollment WHERE id=$1 AND user_id=$2 FOR UPDATE`,
                [id, user],
            )
            if (!row) throw new NotFoundException('Enrollment not found')
            if (row.redeemedAt) throw new ConflictException('This enrollment has already been used')
            if (!row.revokedAt) await client.query('UPDATE monitor_enrollment SET revoked_at=now() WHERE id=$1', [id])
        })
        return { ok: true }
    }

    /**
     * Redeems a token for a new device credential and node. Exactly one of any number of concurrent attempts wins.
     * @param client Network address of the caller, used for rate limiting only.
     * @throws GoneException with one fixed message for an unknown, expired, revoked, used or mismatching token.
     * @throws HttpException with status 429 when the caller exceeds the attempt limit.
     */
    async redeem(input: EnrollmentRedeem, client: string): Promise<EnrollmentRedeemResult> {
        await this.limitAttempts(client)
        const tokenHash = enrollmentTokenHash(input.token)
        const owner = await this.ownerOf(tokenHash)
        if (!owner) throw new GoneException(ENROLLMENT_REJECTED_MESSAGE)
        const credential = deviceCredentialFor(randomBytes(SECRET_ENTROPY_BYTES).toString('base64url'))
        const { nodeId } = await this.monitor.editTree(owner, async (transaction) => {
            const row = await this.lockRedeemable(transaction, tokenHash)
            if (!row || !this.fitsPlatform(row, input)) throw new GoneException(ENROLLMENT_REJECTED_MESSAGE)
            const bound = await this.monitor.bindDevice(transaction, owner, input.identity, hashSecret(credential))
            await transaction.query('UPDATE monitor_enrollment SET redeemed_at=now(), node_id=$2 WHERE id=$1', [
                row.id,
                bound.nodeId,
            ])
            return bound
        })
        this.nodeQuota.remember(hashSecret(credential), nodeId)
        return { nodeId, token: credential }
    }

    private ttlMinutes(requested: number | undefined): number {
        try {
            return resolveTtlMinutes(this.policy, requested)
        } catch (error) {
            throw new BadRequestException(error instanceof Error ? error.message : 'Invalid lifetime')
        }
    }

    private async limitAttempts(client: string): Promise<void> {
        const key = 'enrollment-redeem:' + client.replace(/[^a-zA-Z0-9_.:-]/g, '_')
        const state = await this.rateLimit.consume(key, ENROLLMENT_REDEEM_ATTEMPTS_PER_WINDOW)
        if (!state.allowed) throw new HttpException('Too many enrollment attempts', HttpStatus.TOO_MANY_REQUESTS)
    }

    private async ownerOf(tokenHash: string): Promise<string | undefined> {
        const {
            rows: [row],
        } = await this.database.pool.query<{ userId: string }>(
            `SELECT user_id AS "userId" FROM monitor_enrollment
             WHERE token_hash=$1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
            [tokenHash],
        )
        return row?.userId
    }

    private async lockRedeemable(client: PoolClient, tokenHash: string): Promise<RedeemableRow | undefined> {
        const {
            rows: [row],
        } = await client.query<RedeemableRow>(
            `SELECT id,platform FROM monitor_enrollment
             WHERE token_hash=$1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
             FOR UPDATE`,
            [tokenHash],
        )
        return row
    }

    private fitsPlatform(row: RedeemableRow, input: EnrollmentRedeem): boolean {
        return !row.platform || enrollmentPlatformMatches(row.platform, input.identity.platform)
    }

    private async pendingCount(client: PoolClient, user: string): Promise<number> {
        const {
            rows: [row],
        } = await client.query<{ count: string }>(
            `SELECT count(*) FROM monitor_enrollment
             WHERE user_id=$1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
            [user],
        )
        return Number(row.count)
    }

    private async pruneClosed(client: PoolClient, user: string): Promise<void> {
        await client.query(
            `DELETE FROM monitor_enrollment WHERE id IN (
                SELECT id FROM monitor_enrollment
                WHERE user_id=$1
                  AND GREATEST(expires_at, COALESCE(redeemed_at, expires_at), COALESCE(revoked_at, expires_at))
                      < now() - $2 * interval '1 millisecond'
                LIMIT $3)`,
            [user, ENROLLMENT_RETAIN_CLOSED_MS, ENROLLMENT_PRUNE_BATCH],
        )
    }
}
