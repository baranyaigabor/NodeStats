import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger'
import {
    CheckoutSessionSchema,
    MonitorIdentitySchema,
    MonitorSampleSchema,
    MonitorIngestResultSchema,
    MonitorTasksSchema,
    MonitorTaskTargetSchema,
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
import { MonitorController } from './monitor/monitor.controller.js'
import { MonitorService } from './monitor/monitor.service.js'
import { RateLimitService } from './rate-limit/rate-limit.service.js'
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
        RateLimitService,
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
        description: 'Supply both absolute bounds together for a window of up to 30 days.',
    })),
]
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
    'post /api/monitor/samples': monitorOperation(
        'ingestNodeSample',
        'Record a telemetry sample',
        MonitorIngestResultSchema,
        MonitorSampleSchema,
        [{ nodeToken: [] }],
        201,
    ),
    'get /api/monitor/tree': {
        ...monitorOperation('getNodeTree', 'Get your ordered folders and nodes', MonitorTreeSchema),
        parameters: [{ name: 'summary', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } }],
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
    'post /api/monitor/nodes/{id}/tasks/force-quit': monitorOperation(
        'forceQuitNodeTask',
        'Request a force quit for one process',
        ok,
        MonitorTaskTargetSchema,
        undefined,
        201,
    ),
    'get /api/monitor/nodes/{id}/workload-actions': {
        ...monitorOperation('getWorkloadActions', 'Read workload control status', WorkloadActionsSchema),
        parameters: [
            nodeParam,
            { name: 'target', in: 'query', required: true, schema: schema(WorkloadTargetSchema, 'input') },
        ],
    },
    'post /api/monitor/nodes/{id}/workload-actions': monitorOperation(
        'requestWorkloadAction',
        'Request one workload action',
        ok,
        WorkloadActionInputSchema,
        undefined,
        201,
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
