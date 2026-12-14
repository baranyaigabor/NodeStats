import {
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
    type OnModuleDestroy,
    type OnModuleInit,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import {
    evaluatePrometheusAlert,
    initialPrometheusAlertStatus,
    parsePrometheusAlertRule,
    parsePrometheusAlertStatus,
    prometheusAlertIntervalMs,
    prometheusAlertLimit,
    readPrometheusAlertSample,
    type PrometheusAlert,
    type PrometheusAlertRule,
    type PrometheusAlertSample,
} from '@fullstack-starter/shared/prometheus-alerts'
import { DatabaseService } from '../database/database.service.js'
import { AlertEngine } from './alerts/alert-engine.js'
import { prometheusRuleKey, prometheusTarget } from './alerts/prometheus-observations.js'
import { configuredSource, readPrometheusReply } from './prometheus.controller.js'

type AlertRow = { id: string; rule: unknown; status: unknown }

function toAlert(row: AlertRow): PrometheusAlert {
    return { id: row.id, ...parsePrometheusAlertRule(row.rule), ...parsePrometheusAlertStatus(row.status) }
}

@Injectable()
export class PrometheusAlertsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(PrometheusAlertsService.name)
    private timer?: NodeJS.Timeout
    private stopping = false
    private readonly stoppingSignal = new AbortController()

    constructor(
        private readonly database: DatabaseService,
        private readonly engine: AlertEngine,
    ) {}

    onModuleInit() {
        void this.schedule()
    }

    onModuleDestroy() {
        this.stopping = true
        this.stoppingSignal.abort()
        clearTimeout(this.timer)
    }

    private source(userId: string): URL {
        const url = configuredSource(userId)
        if (!url) throw new NotFoundException('A Prometheus source is unavailable for this account.')
        return url
    }

    async list(userId: string) {
        this.source(userId)
        const { rows } = await this.database.pool.query<AlertRow>(
            "SELECT id,rule,status FROM monitor_prometheus_alert WHERE user_id=$1 ORDER BY rule->>'name',id",
            [userId],
        )
        return rows.map(toAlert)
    }

    async create(userId: string, rule: PrometheusAlertRule) {
        this.source(userId)
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('prometheus-alerts:' || $1,0))", [userId])
            const { rows } = await client.query<AlertRow>(
                `INSERT INTO monitor_prometheus_alert(id,user_id,rule,status)
                 SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM monitor_prometheus_alert WHERE user_id=$2) < $5
                 RETURNING id,rule,status`,
                [randomUUID(), userId, rule, initialPrometheusAlertStatus, prometheusAlertLimit],
            )
            if (!rows[0])
                throw new ConflictException(`An account can have up to ${prometheusAlertLimit} Prometheus alerts.`)
            await client.query('COMMIT')
            return toAlert(rows[0])
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    async update(userId: string, id: string, rule: PrometheusAlertRule) {
        this.source(userId)
        await this.engine.retire(userId, [prometheusRuleKey(id)], Date.now())
        const { rows } = await this.database.pool.query<AlertRow>(
            `UPDATE monitor_prometheus_alert SET rule=$3,status=$4,next_at=clock_timestamp(),attempt_id=NULL
             WHERE user_id=$1 AND id=$2 RETURNING id,rule,status`,
            [userId, id, rule, initialPrometheusAlertStatus],
        )
        if (!rows[0]) throw new NotFoundException('Prometheus alert not found.')
        return toAlert(rows[0])
    }

    async remove(userId: string, id: string) {
        this.source(userId)
        await this.engine.retire(userId, [prometheusRuleKey(id)], Date.now())
        const result = await this.database.pool.query(
            'DELETE FROM monitor_prometheus_alert WHERE user_id=$1 AND id=$2',
            [userId, id],
        )
        if (!result.rowCount) throw new NotFoundException('Prometheus alert not found.')
        await this.engine.discard(userId, prometheusRuleKey(id))
        return { ok: true as const }
    }

    private async schedule() {
        try {
            await this.evaluateDue()
        } catch (error) {
            if (!this.stopping)
                this.logger.warn('Prometheus alert evaluation will retry.', error instanceof Error ? error.message : '')
        } finally {
            if (!this.stopping) this.timer = setTimeout(() => void this.schedule(), 5000).unref()
        }
    }

    private async evaluateDue() {
        const owner = process.env.NODESTATS_PROMETHEUS_USER_ID
        const url = owner && configuredSource(owner)
        if (!owner || !url || this.stopping) return
        const attempt = randomUUID()
        const { rows } = await this.database.pool.query<AlertRow>(
            `WITH due AS (
                SELECT id FROM monitor_prometheus_alert
                WHERE user_id=$1 AND next_at<=clock_timestamp()
                ORDER BY next_at, id LIMIT 4 FOR UPDATE SKIP LOCKED
             )
             UPDATE monitor_prometheus_alert alert SET
                 attempt_id=$2, next_at=clock_timestamp()+($3::int * interval '1 millisecond')
             FROM due WHERE alert.id=due.id RETURNING alert.id,alert.rule,alert.status`,
            [owner, attempt, prometheusAlertIntervalMs],
        )
        const serverEvaluation = rows.length > 0 && (await this.serverEvaluation(owner))
        await Promise.all(
            rows.map(async (row) => {
                const alert = toAlert(row)
                const sample = await this.sample(url, alert.expression)
                if (this.stopping) return
                const checkedAt = Date.now()
                const status = evaluatePrometheusAlert(alert, alert, sample, checkedAt)
                const { rowCount } = await this.database.pool.query(
                    'UPDATE monitor_prometheus_alert SET status=$3 WHERE id=$1 AND attempt_id=$2',
                    [alert.id, attempt, status],
                )
                if (serverEvaluation && rowCount) await this.report(owner, alert, sample, checkedAt)
            }),
        )
    }

    private async serverEvaluation(userId: string): Promise<boolean> {
        const { rows } = await this.database.pool.query<{ server_evaluation: boolean }>(
            'SELECT server_evaluation FROM monitor_alert_settings WHERE user_id=$1',
            [userId],
        )
        return rows[0]?.server_evaluation === true
    }

    private async report(userId: string, alert: PrometheusAlert, sample: PrometheusAlertSample, at: number) {
        try {
            await this.engine.apply(userId, [prometheusTarget(alert, sample)], at)
        } catch (error) {
            this.logger.warn(
                'Prometheus alert delivery state was not saved.',
                error instanceof Error ? error.message : '',
            )
        }
    }

    private async sample(base: URL, expression: string): Promise<PrometheusAlertSample> {
        const url = new URL(base)
        url.pathname = url.pathname.replace(/\/+$/, '') + '/api/v1/query'
        const form = new URLSearchParams({ query: expression, timeout: '10s', limit: '2' })
        const headers = new Headers({ Accept: 'application/json' })
        const token = process.env.NODESTATS_PROMETHEUS_TOKEN?.trim()
        if (token) headers.set('Authorization', 'Bearer ' + token)
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers,
                body: form,
                redirect: 'error',
                signal: AbortSignal.any([AbortSignal.timeout(12_000), this.stoppingSignal.signal]),
            })
            return readPrometheusAlertSample(response.status, await readPrometheusReply(response))
        } catch {
            return { kind: 'error' }
        }
    }
}
