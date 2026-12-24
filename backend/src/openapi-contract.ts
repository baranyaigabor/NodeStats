import {
    notificationChannel,
    notificationChannelInput,
    notificationChannelPublishInput,
    NotificationChannelsController,
} from './monitor/notification-channels.controller.js'
import { NotificationChannelsService } from './monitor/notification-channels.service.js'
import { PrometheusAlertsController } from './monitor/prometheus-alerts.controller.js'
import { PrometheusAlertsService } from './monitor/prometheus-alerts.service.js'
import {
    PrometheusController,
    prometheusMetadataSchema,
    prometheusQuerySchema,
} from './monitor/prometheus.controller.js'
import { RateLimitService } from './rate-limit/rate-limit.service.js'
import { AlertMutesService } from './monitor/alerts/alert-mutes.service.js'
import { AlertOverviewService } from './monitor/alerts/alert-overview.service.js'
import { AlertSettingsService } from './monitor/alerts/alert-settings.service.js'
import { AlertsController } from './monitor/alerts/alerts.controller.js'
import { AuditController } from './monitor/audit-events/audit.controller.js'
import { AuditReadService } from './monitor/audit-events/audit-read.service.js'
import { AuditRulesService } from './monitor/audit-events/audit-rules.service.js'
import { auditOperations } from './monitor/audit-events/audit-openapi.js'
import { DriftController } from './monitor/drift/drift.controller.js'
import { DriftReadService } from './monitor/drift/drift-read.service.js'
import { ProcessHistoryController } from './monitor/processes/process-history.controller.js'
import { ProcessHistoryService } from './monitor/processes/process-history.service.js'
import { ProcessRulesController } from './monitor/processes/process-rules.controller.js'
import { ProcessRulesService } from './monitor/processes/process-rules.service.js'
import { driftOperations } from './monitor/drift/drift-openapi.js'
import { processHistoryOperations } from './monitor/processes/process-history-openapi.js'
import { processRulesOperations } from './monitor/processes/process-rules-openapi.js'
import { ServiceMapController } from './monitor/service-map/service-map.controller.js'
import { ServiceMapReadService } from './monitor/service-map/service-map-read.service.js'
import { serviceMapOperations } from './monitor/service-map/service-map-openapi.js'
import { UptimeController } from './monitor/uptime/uptime.controller.js'
import { UptimeReadService } from './monitor/uptime/uptime-read.service.js'
import { UptimeRulesService } from './monitor/uptime/uptime-rules.service.js'
import { uptimeOperations } from './monitor/uptime/uptime-openapi.js'
import { AnomalyController } from './monitor/anomaly/anomaly.controller.js'
import { BenchmarkController } from './monitor/benchmark/benchmark.controller.js'
import { benchmarkOperations } from './monitor/benchmark/benchmark-openapi.js'
import { BenchmarkService } from './monitor/benchmark/benchmark.service.js'
import { CleanupController } from './monitor/cleanup/cleanup.controller.js'
import { cleanupOperations } from './monitor/cleanup/cleanup-openapi.js'
import { CleanupService } from './monitor/cleanup/cleanup.service.js'
import { AnomalyRulesService } from './monitor/anomaly/anomaly-rules.service.js'
import { AnomalyService } from './monitor/anomaly/anomaly.service.js'
import { MetricsExportController } from './monitor/metrics-export.controller.js'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger'
import {
    alertMuteInputSchema,
    alertMuteListSchema,
    alertMuteSchema,
    alertNoDataBehaviorSchema,
    alertOverviewSchema,
    alertQuickMuteInputSchema,
    alertSettingsInputSchema,
    alertSettingsSchema,
    CheckoutSessionSchema,
    memoryGrowthConfigInputSchema,
    memoryGrowthConfigSchema,
    memoryGrowthSuspectsSchema,
    processWatchInputSchema,
    processWatchListSchema,
    processWatchSchema,
    ControlCommandStatusSchema,
    ControlCommandSubmitSchema,
    EnrollmentCreateSchema,
    EnrollmentCreatedSchema,
    EnrollmentListSchema,
    EnrollmentRedeemResultSchema,
    EnrollmentRedeemSchema,
    MonitorBackfillRequestSchema,
    MonitorBackfillResultSchema,
    MonitorIdentitySchema,
    MonitorSampleSchema,
    MonitorIngestResultSchema,
    MonitorTasksSchema,
    MonitorTaskTargetSchema,
    NodeCapabilityStatusSchema,
    ProcessActionArgsSchema,
    ProcessDetailsJobSchema,
    StartupItemActionArgsSchema,
    StartupItemActionResultSchema,
    ControlJobStateSchema,
    WorkloadActionInputSchema,
    WorkloadActionsSchema,
    WorkloadTargetSchema,
    MonitorTreeSchema,
    MonitorFolderSchema,
    MonitorFolderPatchSchema,
    MonitorNodePatchSchema,
    MonitorLiveSchema,
    MonitorHistorySchema,
    MonitorSeriesSchema,
    MonitorRangeSchema,
    NativeExchangeSchema,
    NodeControlStatusSchema,
    NodeSectionSchema,
    NodeSectionsSchema,
    NativeOAuthPollSchema,
    NativeOAuthPollResponseSchema,
    NativeExchangeResponseSchema,
    NativeCallbackResponseSchema,
    NativeStartResponseSchema,
    NativeStartSchema,
    NativeWebHandoffConsumeResponseSchema,
    NativeWebHandoffConsumeSchema,
    NativeWebHandoffResponseSchema,
    ProfileImageUploadResultSchema,
    PublicConfigSchema,
    UpdateJobViewSchema,
    summaryFeedEventSchema,
    summaryFeedMetrics,
    UpdateUserProfileBodySchema,
    UserProfileSchema,
} from '@fullstack-starter/shared'
import { AuthService } from '@thallesp/nestjs-better-auth'
import { z } from 'zod'
import { AppController } from './app.controller.js'
import { NativeAuthController } from './auth/native-auth.controller.js'
import { NativeAuthService } from './auth/native-auth.service.js'
import { CacheService } from './cache/cache.service.js'
import { DatabaseService } from './database/database.service.js'
import { PaymentController } from './payment/payment.controller.js'
import { PaymentService } from './payment/payment.service.js'
import { ProfileImageController } from './profile-image/profile-image.controller.js'
import { ProfileImageService } from './profile-image/profile-image.service.js'
import { SearchService } from './search/search.service.js'
import { StorageController } from './storage/storage.controller.js'
import { StorageService } from './storage/storage.service.js'
import { EnergyController } from './monitor/energy/energy.controller.js'
import { EnergyService } from './monitor/energy/energy.service.js'
import { energyOperations } from './monitor/energy/energy-openapi.js'
import { TariffService } from './monitor/energy/tariff.service.js'
import { CommandService } from './monitor/control/command-service.js'
import { ControlController } from './monitor/control/control.controller.js'
import { LogStreamManager } from './monitor/log-streams/log-stream-manager.js'
import { LogsController } from './monitor/log-streams/logs.controller.js'
import { logOperations } from './monitor/log-streams/logs-openapi.js'
import { SectionReader } from './monitor/sections/section-reader.js'
import { SectionsController } from './monitor/sections/sections.controller.js'
import { EnrollmentController } from './monitor/enrollment/enrollment.controller.js'
import { EnrollmentService } from './monitor/enrollment/enrollment.service.js'
import { MonitorController } from './monitor/monitor.controller.js'
import { MonitorService } from './monitor/monitor.service.js'
import { UpdateJobController } from './monitor/update-job/update-job.controller.js'
import { UpdateJobService } from './monitor/update-job/update-job.service.js'
import { SummaryFeedController } from './monitor/summary-feed/summary-feed.controller.js'
import { SummaryFeedService } from './monitor/summary-feed/summary-feed.service.js'
import { UserController } from './user/user.controller.js'
import { UserService } from './user/user.service.js'
import { VirusScannerService } from './virusscanner/virusscanner.service.js'

// Metadata only: no provider connects to the database, Redis, or external APIs.
@Module({
    controllers: [
        AppController,
        NativeAuthController,
        UserController,
        MonitorController,
        ControlController,
        SectionsController,
        LogsController,
        EnrollmentController,
        UpdateJobController,
        MetricsExportController,
        PrometheusController,
        PrometheusAlertsController,
        NotificationChannelsController,
        AlertsController,
        SummaryFeedController,
        AnomalyController,
        BenchmarkController,
        CleanupController,
        EnergyController,
        DriftController,
        ProcessHistoryController,
        ProcessRulesController,
        AuditController,
        UptimeController,
        ServiceMapController,
        ProfileImageController,
        PaymentController,
        StorageController,
    ],
    providers: [
        AuthService,
        DatabaseService,
        CacheService,
        SearchService,
        VirusScannerService,
        NativeAuthService,
        UserService,
        MonitorService,
        CommandService,
        SectionReader,
        LogStreamManager,
        EnrollmentService,
        UpdateJobService,
        RateLimitService,
        PrometheusAlertsService,
        NotificationChannelsService,
        AlertMutesService,
        AlertOverviewService,
        AlertSettingsService,
        SummaryFeedService,
        AnomalyRulesService,
        AnomalyService,
        BenchmarkService,
        CleanupService,
        EnergyService,
        TariffService,
        DriftReadService,
        ProcessHistoryService,
        ProcessRulesService,
        AuditReadService,
        AuditRulesService,
        UptimeReadService,
        UptimeRulesService,
        ServiceMapReadService,
        ProfileImageService,
        PaymentService,
        StorageService,
    ].map((provide) => ({ provide, useValue: {} })),
})
class ApiContractModule {}

const schema = (value: z.ZodType, io: 'input' | 'output') => z.toJSONSchema(value, { target: 'openapi-3.0', io })
const json = (value: z.ZodType, io: 'input' | 'output' = 'output') => ({
    content: { 'application/json': { schema: schema(value, io) } },
})
const response = (value: z.ZodType, description = 'Successful response') => ({
    description,
    ...json(value),
})
const problem = {
    description: 'Stable API error with a request ID',
    ...json(
        z.object({
            statusCode: z.number().int(),
            code: z.string(),
            message: z.string(),
            requestId: z.string(),
            details: z.array(z.string()).optional(),
        }),
    ),
}
const checkoutResponse = z.object({ id: z.string(), url: z.url().nullable() })

const ok = z.object({ ok: z.literal(true) })
const nodeId = z.object({ nodeId: z.uuid() })
const monitorOperation = (
    operationId: string,
    summary: string,
    output: z.ZodType,
    input?: z.ZodType,
    security: object[] = [{ session: [] }],
    status = 200,
) => ({
    operationId,
    summary,
    tags: ['monitoring'],
    security,
    ...(input ? { requestBody: { required: true, ...json(input, 'input') } } : {}),
    responses: { [status]: response(output), 400: problem, 401: problem, 404: problem, 409: problem, 410: problem },
})
const commandOperation = (...definition: Parameters<typeof monitorOperation>) => {
    const operation = monitorOperation(...definition)
    return { ...operation, responses: { ...operation.responses, 403: problem, 422: problem, 429: problem } }
}
const sectionParam = {
    name: 'name',
    in: 'path',
    required: true,
    schema: { type: 'string', pattern: '^[a-z][A-Za-z0-9]{0,31}$' },
}
const commandParam = { name: 'commandId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
const nodeParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
const historyRangeParams = [
    {
        name: 'range',
        in: 'query',
        required: false,
        schema: schema(MonitorRangeSchema, 'input'),
        description: 'Relative lookback, such as 45m or 3h. Defaults to 15m when no bounds are supplied.',
    },
    ...['from', 'to'].map((name) => ({
        name,
        in: 'query',
        required: false,
        schema: { type: 'string', format: 'date-time' },
        description: 'Supply both absolute bounds together for a window of up to 90 days.',
    })),
    {
        name: 'percentiles',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['true', 'false'], default: 'false' },
        description:
            'Include the 95th percentile of every point. Points without a complete distribution report p95Missing.',
    },
]
const prometheusMetadataResult = z.object({ values: z.array(z.string()) })
const prometheusAlertInput = z.object({
    name: z.string().min(1).max(80),
    expression: z.string().min(1).max(2048),
    comparison: z.enum(['above', 'below']),
    threshold: z.number(),
    durationSeconds: z.number().int().min(0).max(86_400),
    noData: alertNoDataBehaviorSchema.optional(),
})
const prometheusAlert = prometheusAlertInput.extend({
    id: z.uuid(),
    state: z.enum(['waiting', 'normal', 'pending', 'firing', 'no-data', 'error']),
    value: z.number().nullable(),
    checkedAt: z.number().nullable(),
    since: z.number().nullable(),
    lastFiredAt: z.number().nullable(),
})
const prometheusAlertParam = { ...nodeParam, description: 'Prometheus alert ID' }
const notificationChannelState = z.object({
    configured: z.boolean(),
    enabled: z.boolean(),
    excludedNodeIds: z.array(z.uuid()),
    includeLikelyCause: z.boolean(),
    destination: z.object({ label: z.string() }).optional(),
    lastError: z.string().optional(),
})
const notificationChannelParam = {
    name: 'channel',
    in: 'path',
    required: true,
    schema: schema(notificationChannel, 'input'),
}
const operations: Record<
    string,
    {
        operationId: string
        tags: string[]
        summary: string
        parameters?: object[]
        requestBody?: object
        responses: Record<string, object>
        security?: object[]
    }
> = {
    'post /api/monitor/nodes/{id}/metrics-token': {
        ...monitorOperation(
            'issueMetricsToken',
            'Issue or rotate a read-only token for this node',
            z.object({ token: z.string() }),
            undefined,
            undefined,
            201,
        ),
        parameters: [nodeParam],
    },
    'delete /api/monitor/nodes/{id}/metrics-token': {
        ...monitorOperation('revokeMetricsToken', 'Revoke the metrics token for this node', ok),
        parameters: [nodeParam],
    },
    'get /api/monitor/prometheus/source': monitorOperation(
        'getPrometheusSource',
        'Check for an authorized deployment-managed Prometheus source',
        z.object({ available: z.boolean() }),
    ),
    'post /api/monitor/prometheus/query': {
        ...monitorOperation(
            'queryPrometheusSource',
            'Run a PromQL range query against the configured source',
            z.object({ status: z.number().int(), body: z.string(), step: z.number().int() }),
            prometheusQuerySchema,
        ),
        responses: {
            200: response(z.object({ status: z.number().int(), body: z.string(), step: z.number().int() })),
            400: problem,
            401: problem,
            404: problem,
            429: problem,
            502: problem,
            504: problem,
        },
    },
    'post /api/monitor/prometheus/metadata': {
        ...monitorOperation(
            'discoverPrometheusMetadata',
            'Discover labels for the authorized Prometheus source',
            prometheusMetadataResult,
            prometheusMetadataSchema,
        ),
        responses: {
            200: response(prometheusMetadataResult),
            400: problem,
            401: problem,
            404: problem,
            429: problem,
            502: problem,
            504: problem,
        },
    },
    'get /api/monitor/notification-channels': monitorOperation(
        'listNotificationChannels',
        'List notification channels for this account',
        z.record(notificationChannel, notificationChannelState),
    ),
    'put /api/monitor/notification-channels/{channel}': {
        ...monitorOperation(
            'saveNotificationChannel',
            'Save a notification channel and its node selection',
            notificationChannelState,
            notificationChannelInput,
        ),
        parameters: [notificationChannelParam],
    },
    'post /api/monitor/notification-channels/{channel}/test': {
        ...monitorOperation('testNotificationChannel', 'Send a test notification', ok),
        parameters: [notificationChannelParam],
        responses: { 200: response(ok), 400: problem, 401: problem, 429: problem, 503: problem },
    },
    'post /api/monitor/notification-channels/publish': {
        ...monitorOperation(
            'publishNotificationAlerts',
            'Deliver host alerts to configured notification channels',
            ok,
            notificationChannelPublishInput,
        ),
        responses: { 200: response(ok), 400: problem, 401: problem, 429: problem },
    },
    'get /api/monitor/alerts/settings': monitorOperation(
        'getAlertSettings',
        'Read the alert settings of this account',
        alertSettingsSchema,
    ),
    'put /api/monitor/alerts/settings': monitorOperation(
        'updateAlertSettings',
        'Update where alerts are evaluated, the time zone and the no-data behavior',
        alertSettingsSchema,
        alertSettingsInputSchema,
    ),
    'get /api/monitor/alerts/overview': {
        ...monitorOperation(
            'getAlertOverview',
            'List open incidents, recent alert events and active snoozes',
            alertOverviewSchema,
        ),
        parameters: [
            {
                name: 'events',
                in: 'query',
                required: false,
                schema: { type: 'integer', minimum: 1, maximum: 100 },
                description: 'Number of recent events. Defaults to 50.',
            },
        ],
    },
    'get /api/monitor/alerts/mutes': monitorOperation(
        'listAlertMutes',
        'List the active alert snoozes of this account',
        alertMuteListSchema,
    ),
    'put /api/monitor/alerts/mutes': monitorOperation(
        'setAlertMute',
        'Snooze alert delivery for an account, a node or a rule until a UTC instant',
        alertMuteSchema,
        alertMuteInputSchema,
    ),
    'post /api/monitor/alerts/mutes/quick': monitorOperation(
        'quickMuteAlerts',
        'Snooze alert delivery for one hour or a custom number of minutes without shortening a longer snooze',
        alertMuteSchema,
        alertQuickMuteInputSchema,
    ),
    'delete /api/monitor/alerts/mutes/{id}': {
        ...monitorOperation('clearAlertMute', 'End an alert snooze now', ok),
        parameters: [{ ...nodeParam, description: 'Snooze ID' }],
    },
    'get /api/monitor/anomaly/config': monitorOperation(
        'getMemoryGrowthConfig',
        'Read the sustained memory growth rule of this account',
        memoryGrowthConfigSchema,
    ),
    'put /api/monitor/anomaly/config': monitorOperation(
        'updateMemoryGrowthConfig',
        'Enable, disable or tune the sustained memory growth rule',
        memoryGrowthConfigSchema,
        memoryGrowthConfigInputSchema,
    ),
    'get /api/monitor/anomaly/suspects': {
        ...monitorOperation(
            'getMemoryGrowthSuspects',
            'List the workloads and processes that show sustained memory growth',
            memoryGrowthSuspectsSchema,
        ),
        parameters: [
            {
                name: 'nodeId',
                in: 'query',
                required: false,
                schema: { type: 'string', format: 'uuid' },
                description: 'Limit the answer to one node of the account.',
            },
        ],
    },
    'get /api/monitor/anomaly/watches': monitorOperation(
        'listProcessWatches',
        'List the processes this account watches for memory growth',
        processWatchListSchema,
    ),
    'post /api/monitor/anomaly/watches': monitorOperation(
        'watchProcessMemory',
        'Watch the memory of a process by name on a node',
        processWatchSchema,
        processWatchInputSchema,
        undefined,
        201,
    ),
    'delete /api/monitor/anomaly/watches/{id}': {
        ...monitorOperation('unwatchProcessMemory', 'Stop watching a process', ok),
        parameters: [{ ...nodeParam, description: 'Watch ID' }],
    },
    'get /api/monitor/prometheus/alerts': monitorOperation(
        'listPrometheusAlerts',
        'List Prometheus alerts for this account',
        z.array(prometheusAlert),
    ),
    'post /api/monitor/prometheus/alerts': monitorOperation(
        'createPrometheusAlert',
        'Create a Prometheus alert',
        prometheusAlert,
        prometheusAlertInput,
        undefined,
        201,
    ),
    'patch /api/monitor/prometheus/alerts/{id}': {
        ...monitorOperation(
            'updatePrometheusAlert',
            'Update a Prometheus alert',
            prometheusAlert,
            prometheusAlertInput,
        ),
        parameters: [prometheusAlertParam],
    },
    'delete /api/monitor/prometheus/alerts/{id}': {
        ...monitorOperation('deletePrometheusAlert', 'Delete a Prometheus alert', ok),
        parameters: [prometheusAlertParam],
    },
    'get /api/monitor/metrics': {
        operationId: 'scrapeNodeMetrics',
        summary: 'Scrape permitted gauges for the credential’s node',
        tags: ['monitoring'],
        security: [{ metricsToken: [] }],
        responses: {
            200: {
                description: 'Prometheus text exposition',
                content: { 'text/plain': { schema: { type: 'string' } } },
            },
            401: problem,
        },
    },
    'post /api/monitor/pair/start': monitorOperation(
        'startNodePairing',
        'Request a pairing code',
        z.object({ code: z.string(), secret: z.string(), expiresAt: z.iso.datetime() }),
        MonitorIdentitySchema,
        [],
        201,
    ),
    'post /api/monitor/pair/poll': monitorOperation(
        'pollNodePairing',
        'Exchange an approved request for a node credential',
        z.union([
            z.object({ status: z.literal('pending') }),
            z.object({ status: z.literal('approved'), nodeId: z.uuid(), token: z.string() }),
        ]),
        z.object({ secret: z.string().length(43) }),
        [],
        201,
    ),
    'post /api/monitor/pair/approve': monitorOperation(
        'approveNodePairing',
        'Pair a node with your account',
        nodeId,
        z.object({ code: z.string() }),
        undefined,
        201,
    ),
    'post /api/monitor/enrollments': monitorOperation(
        'createNodeEnrollment',
        'Create a short lived, single use enrollment for installing an agent',
        EnrollmentCreatedSchema,
        EnrollmentCreateSchema,
        undefined,
        201,
    ),
    'get /api/monitor/enrollments': monitorOperation(
        'listNodeEnrollments',
        'List the enrollments that can still be redeemed',
        EnrollmentListSchema,
    ),
    'delete /api/monitor/enrollments/{id}': {
        ...monitorOperation('revokeNodeEnrollment', 'Revoke a pending enrollment', ok),
        parameters: [nodeParam],
    },
    'post /api/monitor/enroll/redeem': commandOperation(
        'redeemNodeEnrollment',
        'Exchange an enrollment token for a node credential',
        EnrollmentRedeemResultSchema,
        EnrollmentRedeemSchema,
        [],
        201,
    ),
    'post /api/monitor/samples': monitorOperation(
        'ingestNodeSample',
        'Record a telemetry sample',
        MonitorIngestResultSchema,
        MonitorSampleSchema,
        [{ nodeToken: [] }],
        201,
    ),
    'post /api/monitor/samples/backfill': {
        ...monitorOperation(
            'backfillNodeSamples',
            'Replay buffered telemetry samples from an outage',
            MonitorBackfillResultSchema,
            MonitorBackfillRequestSchema,
            [{ nodeToken: [] }],
            201,
        ),
        responses: {
            201: response(MonitorBackfillResultSchema),
            400: problem,
            401: problem,
            404: problem,
            409: problem,
            410: problem,
            413: problem,
            429: problem,
        },
    },
    'get /api/monitor/tree': {
        ...monitorOperation('getNodeTree', 'Get your ordered folders and nodes', MonitorTreeSchema),
        parameters: [{ name: 'summary', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } }],
    },
    'get /api/monitor/summary-feed': {
        ...monitorOperation('streamNodeSummaryFeed', 'Stream your node summaries as Server-Sent Events', z.never()),
        parameters: [
            {
                name: 'metrics',
                in: 'query',
                required: false,
                schema: { type: 'string', example: summaryFeedMetrics.join(',') },
                description: 'Comma separated metric fields to include. Defaults to all of them.',
            },
            { name: 'workloads', in: 'query', required: false, schema: { type: 'string', enum: ['true', 'false'] } },
        ],
        responses: {
            200: {
                description:
                    'A snapshot first, then versioned changes. Reconnect for a fresh snapshot when a sequence gap appears. The stream ends after five minutes at most; GET /monitor/tree?summary=1 stays the fallback.',
                content: { 'text/event-stream': { schema: schema(summaryFeedEventSchema, 'output') } },
            },
            400: problem,
            401: problem,
            429: problem,
            503: problem,
        },
    },
    'post /api/monitor/folders': monitorOperation(
        'createNodeFolder',
        'Create a folder',
        MonitorFolderSchema,
        z.object({ name: MonitorIdentitySchema.shape.name }),
        undefined,
        201,
    ),
    'patch /api/monitor/folders/{id}': monitorOperation(
        'updateNodeFolder',
        'Rename or reorder a folder',
        ok,
        MonitorFolderPatchSchema,
    ),
    'delete /api/monitor/folders/{id}': monitorOperation(
        'deleteNodeFolder',
        'Move children to the root and delete their folder',
        ok,
    ),
    'get /api/monitor/nodes/{id}/tasks': monitorOperation('getNodeTasks', 'Get node processes', MonitorTasksSchema),
    'post /api/monitor/nodes/{id}/tasks/force-quit': commandOperation(
        'forceQuitNodeTask',
        'Request a force quit for one process',
        ok,
        MonitorTaskTargetSchema,
        undefined,
        201,
    ),
    'post /api/monitor/nodes/{id}/tasks/action': commandOperation(
        'runNodeTaskAction',
        'Request a process action (quit, force quit, suspend, resume, priority) for a process or tree',
        z.object({ ok: z.literal(true), id: z.uuid(), state: ControlJobStateSchema }),
        ProcessActionArgsSchema,
        undefined,
        201,
    ),
    'get /api/monitor/nodes/{id}/startup-items/control': monitorOperation(
        'getNodeStartupItemsControl',
        'Read startup item control support and capabilities for a node',
        z.object({
            supported: z.boolean(),
            connected: z.boolean(),
            capabilities: NodeCapabilityStatusSchema.optional(),
            latest: z
                .object({
                    id: z.uuid(),
                    state: ControlJobStateSchema,
                    failureCode: z.string().optional(),
                    result: StartupItemActionResultSchema.optional(),
                })
                .optional(),
        }),
    ),
    'post /api/monitor/nodes/{id}/startup-items/action': commandOperation(
        'runNodeStartupItemAction',
        'Request a startup item or service action (enable, disable, start, stop, restart)',
        z.object({ ok: z.literal(true), id: z.uuid(), state: ControlJobStateSchema }),
        StartupItemActionArgsSchema,
        undefined,
        201,
    ),
    'get /api/monitor/nodes/{id}/startup-items/actions/{commandId}': {
        ...monitorOperation(
            'getNodeStartupItemActionStatus',
            'Read status and observed post-action state of a startup item command',
            ControlCommandStatusSchema.extend({
                result: StartupItemActionResultSchema.optional(),
            }),
        ),
        parameters: [nodeParam, { name: 'commandId', in: 'path', required: true, schema: schema(z.uuid(), 'input') }],
    },
    'post /api/monitor/nodes/{id}/tasks/details': commandOperation(
        'requestNodeTaskDetails',
        'Request on-demand process details for one process',
        ProcessDetailsJobSchema,
        MonitorTaskTargetSchema,
        undefined,
        201,
    ),
    'get /api/monitor/nodes/{id}/tasks/details/{commandId}': {
        ...monitorOperation(
            'getNodeTaskDetails',
            'Read the status and details payload of a process details request',
            ProcessDetailsJobSchema,
        ),
        parameters: [nodeParam, commandParam],
    },
    'get /api/monitor/nodes/{id}/workload-actions': {
        ...monitorOperation('getWorkloadActions', 'Read workload control status', WorkloadActionsSchema),
        parameters: [
            nodeParam,
            { name: 'target', in: 'query', required: true, schema: schema(WorkloadTargetSchema, 'input') },
        ],
    },
    'post /api/monitor/nodes/{id}/workload-actions': commandOperation(
        'requestWorkloadAction',
        'Request one workload action',
        ok,
        WorkloadActionInputSchema,
        undefined,
        201,
    ),
    'post /api/monitor/nodes/{id}/commands': commandOperation(
        'submitNodeCommand',
        'Queue one command for the agent of a node',
        ControlCommandStatusSchema,
        ControlCommandSubmitSchema,
        undefined,
        201,
    ),
    'get /api/monitor/nodes/{id}/commands/{commandId}': {
        ...monitorOperation('getNodeCommand', 'Read the status of one command', ControlCommandStatusSchema),
        parameters: [nodeParam, commandParam],
    },
    'get /api/monitor/nodes/{id}/control': monitorOperation(
        'getNodeControl',
        'Read the control channel connection and the capabilities of a node',
        NodeControlStatusSchema,
    ),
    'get /api/monitor/nodes/{id}/sections': {
        ...monitorOperation(
            'listNodeSections',
            'Read the latest sections a node reported, with their freshness',
            NodeSectionsSchema,
        ),
        parameters: [nodeParam],
    },
    'get /api/monitor/nodes/{id}/sections/{name}': {
        ...monitorOperation(
            'getNodeSection',
            'Read one section of a node. A section the node never reported is unknown',
            NodeSectionSchema,
        ),
        parameters: [nodeParam, sectionParam],
    },
    'get /api/monitor/nodes/{id}/update': monitorOperation(
        'getNodeUpdate',
        'Read the latest remote update of a node',
        UpdateJobViewSchema,
    ),
    'patch /api/monitor/nodes/{id}': monitorOperation(
        'updateNode',
        'Rename, move, reorder, or change the refresh rate of a node',
        ok,
        MonitorNodePatchSchema,
    ),
    'delete /api/monitor/nodes/{id}': monitorOperation(
        'deleteNode',
        'Revoke the credential and delete the node and its history',
        ok,
    ),
    'get /api/monitor/nodes/{id}/live': monitorOperation(
        'getLiveNode',
        'Read the latest sensor measurements',
        MonitorLiveSchema,
    ),
    'get /api/monitor/nodes/{id}/history': {
        ...monitorOperation('getNodeHistory', 'Read one time series', MonitorHistorySchema),
        parameters: [
            nodeParam,
            ...historyRangeParams,
            { name: 'key', in: 'query', required: false, schema: { type: 'string', default: 'cpu.usage' } },
        ],
    },
    'get /api/monitor/nodes/{id}/history/batch': {
        ...monitorOperation('getNodeSeries', 'Read synchronized time series', MonitorSeriesSchema),
        parameters: [
            nodeParam,
            ...historyRangeParams,
            {
                name: 'keys',
                in: 'query',
                required: true,
                schema: { type: 'string' },
                description: 'Comma-separated metric keys (up to 24).',
            },
        ],
    },
    ...energyOperations(monitorOperation, nodeParam, schema),
    ...benchmarkOperations(monitorOperation, nodeParam),
    ...cleanupOperations(monitorOperation, nodeParam),
    ...logOperations(nodeParam, problem, schema),
    ...driftOperations(monitorOperation, nodeParam, schema),
    ...processHistoryOperations(monitorOperation, nodeParam, schema),
    ...processRulesOperations(monitorOperation, nodeParam, schema),
    ...auditOperations(monitorOperation, nodeParam, schema),
    ...uptimeOperations(monitorOperation, nodeParam, schema),
    ...serviceMapOperations(monitorOperation, nodeParam, schema),
    'get /api/health': {
        operationId: 'getHealth',
        tags: ['health'],
        summary: 'Check required services',
        responses: {
            200: response(z.object({ status: z.literal('ok') })),
            503: problem,
        },
    },
    'get /api/health/live': {
        operationId: 'getLiveness',
        tags: ['health'],
        summary: 'Check process liveness',
        responses: { 200: response(z.object({ status: z.literal('ok') })) },
    },
    'get /api/config': {
        operationId: 'getPublicConfig',
        tags: ['config'],
        summary: 'Read public feature configuration',
        responses: { 200: response(PublicConfigSchema) },
    },
    'get /api/users/me': {
        operationId: 'getCurrentUserProfile',
        tags: ['users'],
        summary: 'Get current user profile',
        security: [{ session: [] }, { nativeToken: [] }],
        responses: { 200: response(UserProfileSchema), 401: problem },
    },
    'patch /api/users/me': {
        operationId: 'updateCurrentUserProfile',
        tags: ['users'],
        summary: 'Update current user profile',
        security: [{ session: [] }, { nativeToken: [] }],
        requestBody: {
            required: true,
            ...json(UpdateUserProfileBodySchema, 'input'),
        },
        responses: { 200: response(UserProfileSchema), 400: problem, 401: problem },
    },
    'post /api/profile-images/optimize': {
        operationId: 'uploadProfileImage',
        tags: ['profile-images'],
        summary: 'Optimize and upload a profile image',
        security: [{ session: [] }, { nativeToken: [] }],
        requestBody: {
            required: true,
            content: {
                'multipart/form-data': {
                    schema: {
                        type: 'object',
                        required: ['file'],
                        properties: { file: { type: 'string', format: 'binary' } },
                    },
                },
            },
        },
        responses: {
            201: response(ProfileImageUploadResultSchema),
            400: problem,
            401: problem,
        },
    },
    'post /api/payments/checkout/sessions': {
        operationId: 'createCheckoutSession',
        tags: ['payments'],
        summary: 'Create a Stripe checkout session',
        security: [{ session: [] }, { nativeToken: [] }],
        requestBody: { required: true, ...json(CheckoutSessionSchema, 'input') },
        responses: { 201: response(checkoutResponse), 400: problem, 401: problem },
    },
    'post /api/payments/webhooks/stripe': {
        operationId: 'handleStripeWebhook',
        tags: ['payments'],
        summary: 'Receive a signed Stripe webhook',
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: { type: 'object', additionalProperties: true },
                },
            },
        },
        responses: {
            201: response(z.object({ received: z.literal(true) })),
            400: problem,
        },
    },
    'post /api/native-auth/start': {
        operationId: 'startNativeAuth',
        tags: ['native-auth'],
        summary: 'Begin native sign-in or password reset',
        requestBody: { required: true, ...json(NativeStartSchema, 'input') },
        responses: { 201: response(NativeStartResponseSchema), 400: problem },
    },
    'get /api/native-auth/oauth/{flow}': {
        operationId: 'openDesktopOAuth',
        tags: ['native-auth'],
        summary: 'Open the desktop sign-in provider',
        parameters: [{ name: 'flow', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
            302: { description: 'Redirect to the provider' },
            204: { description: 'The app can retrieve the provider error' },
            400: problem,
        },
    },
    'get /api/native-auth/oauth/{flow}/error': {
        operationId: 'cancelDesktopOAuth',
        tags: ['native-auth'],
        summary: 'Return provider sign-in failure to the desktop app',
        parameters: [
            { name: 'flow', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'error', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 204: { description: 'The app can retrieve the provider error' }, 400: problem },
    },
    'post /api/native-auth/oauth/poll': {
        operationId: 'pollDesktopOAuth',
        tags: ['native-auth'],
        summary: 'Check the desktop OAuth result and claim the email-code challenge',
        requestBody: { required: true, ...json(NativeOAuthPollSchema, 'input') },
        responses: {
            201: {
                ...response(NativeOAuthPollResponseSchema),
                headers: {
                    'Set-Cookie': {
                        description: 'The pending email-code challenge when the provider sign-in is ready.',
                        schema: { type: 'string' },
                    },
                },
            },
            400: problem,
        },
    },
    'post /api/native-auth/authorize': {
        operationId: 'authorizeNativeAuth',
        tags: ['native-auth'],
        summary: 'Approve native sign-in from a browser session',
        security: [{ session: [] }, { nativeToken: [] }],
        requestBody: {
            required: true,
            ...json(z.object({ flow: z.string() }), 'input'),
        },
        responses: {
            201: response(NativeCallbackResponseSchema),
            400: problem,
            401: problem,
        },
    },
    'post /api/native-auth/exchange': {
        operationId: 'exchangeNativeAuth',
        tags: ['native-auth'],
        summary: 'Exchange a native authorization code',
        requestBody: { required: true, ...json(NativeExchangeSchema, 'input') },
        responses: { 201: response(NativeExchangeResponseSchema), 400: problem },
    },
    'post /api/native-auth/reset-handoff': {
        operationId: 'resetNativeAuth',
        tags: ['native-auth'],
        summary: 'Hand off a password reset to a native app',
        requestBody: {
            required: true,
            ...json(z.object({ flow: z.string(), token: z.string() }), 'input'),
        },
        responses: { 201: response(NativeCallbackResponseSchema), 400: problem },
    },
    'post /api/native-auth/web-handoff': {
        operationId: 'createNativeWebHandoff',
        tags: ['native-auth'],
        summary: 'Create a single-use desktop-to-web sign-in handoff',
        security: [{ nativeToken: [] }],
        responses: { 201: response(NativeWebHandoffResponseSchema), 400: problem, 401: problem },
    },
    'post /api/native-auth/web-handoff/consume': {
        operationId: 'consumeNativeWebHandoff',
        tags: ['native-auth'],
        summary: 'Exchange a desktop-to-web handoff code for a browser session',
        requestBody: { required: true, ...json(NativeWebHandoffConsumeSchema, 'input') },
        responses: { 201: response(NativeWebHandoffConsumeResponseSchema), 400: problem },
    },
    'get /api/files/images/profile-images/{userId}/{filename}': {
        operationId: 'getLocalProfileImage',
        tags: ['files'],
        summary: 'Read a local development profile image',
        responses: {
            200: {
                description: 'WebP image',
                content: {
                    'image/webp': { schema: { type: 'string', format: 'binary' } },
                },
            },
            404: problem,
        },
    },
}

export async function createApiContract(): Promise<OpenAPIObject> {
    const app = await NestFactory.create(ApiContractModule, { logger: false })
    try {
        app.setGlobalPrefix('api')
        const document = SwaggerModule.createDocument(
            app,
            new DocumentBuilder()
                .setTitle('Fullstack application API')
                .setVersion('1.0.0')
                .addCookieAuth(
                    'better-auth.session_token',
                    { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' },
                    'session',
                )
                .addBearerAuth(undefined, 'nativeToken')
                .build(),
        )
        const found = new Set<string>()
        for (const [path, methods] of Object.entries(document.paths)) {
            for (const [method, operation] of Object.entries(methods ?? {})) {
                const key = `${method} ${path}`
                const definition = operations[key]
                if (!definition) throw new Error(`Undocumented application route: ${key}`)
                Object.assign(operation, definition)
                found.add(key)
            }
        }
        for (const key of Object.keys(operations)) {
            if (!found.has(key)) throw new Error(`OpenAPI route no longer exists: ${key}`)
        }
        // Public auth routes belong to Better Auth, whose protocol is documented separately.
        document.components ??= {}
        document.components.securitySchemes = {
            session: {
                type: 'apiKey',
                in: 'cookie',
                name: 'better-auth.session_token',
                description: 'Browser session; native clients use bearer tokens.',
            },
            nodeToken: { type: 'http', scheme: 'bearer', description: 'Write-only NodeStats telemetry credential.' },
            metricsToken: {
                type: 'http',
                scheme: 'bearer',
                description: 'Read-only token for one node’s metrics export.',
            },
            nativeToken: {
                type: 'http',
                scheme: 'bearer',
                description: 'Native secure-storage session token.',
            },
        }
        return document
    } finally {
        await app.close()
    }
}
