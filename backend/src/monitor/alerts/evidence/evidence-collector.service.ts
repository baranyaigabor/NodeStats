import { Injectable, Logger } from '@nestjs/common'
import type { AlertEvidence } from '@fullstack-starter/shared'
import type { Pool } from 'pg'
import { DatabaseService } from '../../../database/database.service.js'
import {
    rankRecentChanges,
    resolveEvidenceRule,
    selectTopProcesses,
    type EvidenceChangeCandidate,
} from './evidence-ranking.js'
import {
    queryCleanupChangeCandidates,
    queryCommandChangeCandidates,
    queryDriftChangeCandidates,
    queryProcessHistoryCandidates,
    queryProcessSampleCandidates,
    queryUptimeFailureCandidates,
    type ProcessSourceResult,
} from './evidence-sources.js'

/** Hard upper bound (ms) for collecting firing alert evidence before failing open. */
export const ALERT_EVIDENCE_TIMEOUT_MS = 500

export type EvidenceCollectInput = {
    userId: string
    nodeId: string
    rule: string
    atMs: number
    ruleName?: string | null
    observationData?: Record<string, unknown>
}

export type EvidenceCollectOptions = {
    timeoutMs?: number
    logger?: Pick<Logger, 'warn'>
}

type QueryablePool = Pick<Pool, 'query'>

async function loadProcessSource(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    isOffline: boolean,
): Promise<ProcessSourceResult | null> {
    const history = await queryProcessHistoryCandidates(pool, userId, nodeId, alertAtMs, isOffline)
    if (history && history.candidates.length > 0) return history
    return queryProcessSampleCandidates(pool, userId, nodeId, alertAtMs, isOffline)
}

async function gatherEvidence(
    pool: QueryablePool,
    input: EvidenceCollectInput,
    logger: Pick<Logger, 'warn'>,
): Promise<AlertEvidence | null> {
    const plan = resolveEvidenceRule(input.rule, {
        ruleName: input.ruleName,
        observationData: input.observationData,
    })
    if (!plan) return null

    const [processResult, driftResult, commandResult, cleanupResult, uptimeResult] = await Promise.allSettled([
        loadProcessSource(pool, input.userId, input.nodeId, input.atMs, plan.isOffline),
        queryDriftChangeCandidates(pool, input.userId, input.nodeId, input.atMs),
        queryCommandChangeCandidates(pool, input.userId, input.nodeId, input.atMs),
        queryCleanupChangeCandidates(pool, input.userId, input.nodeId, input.atMs),
        queryUptimeFailureCandidates(pool, input.userId, input.nodeId, input.atMs),
    ])

    let processSource: ProcessSourceResult | null = null
    if (processResult.status === 'fulfilled') {
        processSource = processResult.value
    } else {
        logger.warn(
            `Alert evidence process query failed for ${input.rule} on node ${input.nodeId}: ${
                processResult.reason instanceof Error ? processResult.reason.message : String(processResult.reason)
            }`,
        )
    }

    const changeCandidates: EvidenceChangeCandidate[] = []
    for (const [label, settled] of [
        ['drift', driftResult],
        ['command', commandResult],
        ['cleanup', cleanupResult],
        ['uptime', uptimeResult],
    ] as const) {
        if (settled.status === 'fulfilled') {
            changeCandidates.push(...settled.value)
        } else {
            logger.warn(
                `Alert evidence ${label} query failed for ${input.rule} on node ${input.nodeId}: ${
                    settled.reason instanceof Error ? settled.reason.message : String(settled.reason)
                }`,
            )
        }
    }

    const topProcesses = processSource ? selectTopProcesses(processSource.candidates, plan.resource) : []
    const recentChanges = rankRecentChanges(changeCandidates, {
        alertAtMs: input.atMs,
        topProcessNames: topProcesses.map((process) => process.name),
        watchedProcessName: plan.watchedProcessName,
    })

    if (topProcesses.length === 0 && recentChanges.length === 0) return null

    const staleAgeSeconds =
        plan.isOffline && processSource?.staleAgeSeconds !== undefined ? processSource.staleAgeSeconds : undefined

    return {
        kind: 'evidence',
        collectedAt: new Date(input.atMs).toISOString(),
        resource: plan.resource,
        ...(staleAgeSeconds !== undefined ? { staleAgeSeconds } : {}),
        topProcesses,
        recentChanges,
    }
}

/**
 * Collects firing evidence for one host or process rule within `timeoutMs` (default 500 ms).
 * Always fails open: on timeout or any unexpected error it logs a warning and returns `null`.
 */
export async function collectAlertEvidence(
    pool: QueryablePool,
    input: EvidenceCollectInput,
    options?: EvidenceCollectOptions,
): Promise<AlertEvidence | null> {
    const plan = resolveEvidenceRule(input.rule, {
        ruleName: input.ruleName,
        observationData: input.observationData,
    })
    if (!plan) return null

    const timeoutMs = options?.timeoutMs ?? ALERT_EVIDENCE_TIMEOUT_MS
    const logger = options?.logger ?? new Logger('EvidenceCollectorService')

    let timer: ReturnType<typeof setTimeout> | undefined
    const work = gatherEvidence(pool, input, logger).catch((error) => {
        logger.warn(
            `Alert evidence collection failed for ${input.rule} on node ${input.nodeId}: ${
                error instanceof Error ? error.message : String(error)
            }`,
        )
        return null
    })
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
            logger.warn(
                `Alert evidence collection timed out after ${timeoutMs}ms for ${input.rule} on node ${input.nodeId}.`,
            )
            resolve(null)
        }, timeoutMs)
        timer.unref?.()
    })

    try {
        return await Promise.race([work, timeout])
    } catch (error) {
        logger.warn(
            `Alert evidence collection failed for ${input.rule} on node ${input.nodeId}: ${
                error instanceof Error ? error.message : String(error)
            }`,
        )
        return null
    } finally {
        if (timer) clearTimeout(timer)
    }
}

/**
 * NestJS service that gathers bounded, privacy-safe firing evidence on a separate pool read
 * so errors or timeouts never abort the alert transaction or delay delivery.
 */
@Injectable()
export class EvidenceCollectorService {
    private readonly logger = new Logger(EvidenceCollectorService.name)

    constructor(private readonly database: DatabaseService) {}

    /** Collects evidence for a firing host or process alert, failing open after 500 ms. */
    collect(input: EvidenceCollectInput): Promise<AlertEvidence | null> {
        return collectAlertEvidence(this.database.pool, input, {
            timeoutMs: ALERT_EVIDENCE_TIMEOUT_MS,
            logger: this.logger,
        })
    }
}
