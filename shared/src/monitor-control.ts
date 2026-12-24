import { z } from 'zod'
import { CancelBenchmarkArgsSchema, RunBenchmarkArgsSchema, benchmarkModeOf } from './monitor-benchmark.js'
import { CleanupArgsSchema } from './monitor-cleanup.js'
import { AgentCapabilitiesSchema, NodeCapabilityStatusSchema, type ControlCapability } from './monitor-capabilities.js'
import {
    CONTROL_MAX_FEATURES,
    agentLogEndFields,
    logChunkFields,
    logSubscribeFields,
    serverLogEndFields,
} from './monitor-log-stream.js'
import { SelfUpdateArgsSchema } from './monitor-enrollment.js'
import { MonitorTaskTargetSchema, ProcessActionArgsSchema } from './monitor-tasks.js'
import { WorkloadTargetSchema } from './monitor-workload-actions.js'
import { STARTUP_ITEM_ACTION_FEATURE, StartupItemActionArgsSchema } from './sections/startup-items.js'

export { STARTUP_ITEM_ACTION_FEATURE }

/** Version of the control channel wire protocol documented in `docs/spec/control-protocol.md`. */
export const CONTROL_PROTOCOL_VERSION = 1

/** Feature name an agent lists in `hello.features` when it executes cleanup jobs in dependency order for bundles. */
export const CLEANUP_BUNDLES_FEATURE = 'cleanupBundles.v1'

/** Optional control channel feature advertised in `hello.features` when the agent handles `processDetails`. */
export const PROCESS_DETAILS_FEATURE = 'processDetails.v1'

/** Path of the agent initiated control channel endpoint, below the global API prefix. */
export const MONITOR_CONTROL_PATH = '/api/monitor/control'

/** WebSocket subprotocol an agent offers to select version 1 of the control protocol. */
export const CONTROL_SUBPROTOCOL = 'nodestats.control.v1'

/** Largest accepted text frame in bytes, in both directions. */
export const CONTROL_MAX_MESSAGE_BYTES = 65_536

/** Interval at which the server expects a sign of life from a connected agent. */
export const CONTROL_HEARTBEAT_INTERVAL_MS = 20_000

/** Number of silent heartbeat intervals after which the server closes the connection. */
export const CONTROL_HEARTBEAT_TIMEOUT_FACTOR = 3

/** Commands the server keeps delivered but unfinished per connection at the same time. */
export const CONTROL_MAX_INFLIGHT_COMMANDS = 4

/** Largest number of in-flight command ids an agent may list in `hello.resume`. */
export const CONTROL_RESUME_MAX_INFLIGHT = 16

/** Largest number of unconfirmed result ids an agent may list in `hello.resume`. */
export const CONTROL_RESUME_MAX_UNCONFIRMED = 64

/** Largest log excerpt in characters that a log read command may return. */
export const CONTROL_LOG_MAX_CHARS = 12_000

/** Reconnect guidance for agents: exponential backoff with proportional jitter. */
export const CONTROL_RECONNECT_GUIDANCE = {
    minDelayMs: 1_000,
    maxDelayMs: 60_000,
    multiplier: 2,
    jitterRatio: 0.5,
} as const

/** Application close codes of the control channel, in the private WebSocket range. */
export const ControlCloseCode = {
    protocolViolation: 4400,
    credentialRevoked: 4401,
    helloTimeout: 4408,
    replaced: 4409,
    heartbeatTimeout: 4410,
    rateLimited: 4429,
    unsupportedVersion: 4426,
    backpressure: 4430,
} as const

const timestamp = z.iso.datetime({ offset: true })
const commandId = z.uuid()
const envelope = <Type extends string>(type: Type) => ({
    v: z.literal(CONTROL_PROTOCOL_VERSION),
    type: z.literal(type),
})

/** Command kinds the server can dispatch today. There is no general remote shell or exec kind. */
export const SUPPORTED_COMMAND_KINDS = [
    'processForceQuit',
    'processAction',
    'processDetails',
    'workloadAction',
    'workloadLogs',
    'selfUpdate',
    'runBenchmark',
    'cancelBenchmark',
    'cleanup',
    'startupItemAction',
] as const

/**
 * Supported kinds that only their own domain endpoint queues, because the domain applies limits and keeps
 * records the generic command endpoint knows nothing about.
 */
export const DEDICATED_COMMAND_KINDS = ['runBenchmark', 'cancelBenchmark', 'cleanup'] as const

/** Command kinds reserved in the schema that stay rejected until their own work packages enable them. None is reserved now. */
export const RESERVED_COMMAND_KINDS = [] as const

export const ControlCommandKindSchema = z.enum([...SUPPORTED_COMMAND_KINDS, ...RESERVED_COMMAND_KINDS])
export type ControlCommandKind = z.infer<typeof ControlCommandKindSchema>
export type SupportedCommandKind = (typeof SUPPORTED_COMMAND_KINDS)[number]

export const ProcessForceQuitArgsSchema = MonitorTaskTargetSchema
export const ProcessDetailsArgsSchema = MonitorTaskTargetSchema
export const WorkloadActionArgsSchema = z
    .object({ target: WorkloadTargetSchema, operation: z.enum(['start', 'stop', 'restart']) })
    .strict()
export const WorkloadLogsArgsSchema = z
    .object({ target: WorkloadTargetSchema, maxChars: z.number().int().min(1).max(CONTROL_LOG_MAX_CHARS).optional() })
    .strict()

const commandRequest = <Kind extends SupportedCommandKind, Args extends z.ZodType>(kind: Kind, args: Args) =>
    z.object({ kind: z.literal(kind), args })

/** A command the server may queue, with validated arguments per kind. */
export const ControlCommandRequestSchema = z.discriminatedUnion('kind', [
    commandRequest('processForceQuit', ProcessForceQuitArgsSchema),
    commandRequest('processAction', ProcessActionArgsSchema),
    commandRequest('processDetails', ProcessDetailsArgsSchema),
    commandRequest('workloadAction', WorkloadActionArgsSchema),
    commandRequest('workloadLogs', WorkloadLogsArgsSchema),
    commandRequest('selfUpdate', SelfUpdateArgsSchema),
    commandRequest('runBenchmark', RunBenchmarkArgsSchema),
    commandRequest('cancelBenchmark', CancelBenchmarkArgsSchema),
    commandRequest('cleanup', CleanupArgsSchema),
    commandRequest('startupItemAction', StartupItemActionArgsSchema),
])
export type ControlCommandRequest = z.infer<typeof ControlCommandRequestSchema>

const reservedRequest = z.object({
    kind: z.enum([...DEDICATED_COMMAND_KINDS, ...RESERVED_COMMAND_KINDS]),
    args: z.record(z.string(), z.unknown()),
})

const idempotencyKey = { requestId: commandId.optional() }

/** Body of the generic command endpoint. `requestId` makes the submission idempotent per node. */
export const ControlCommandSubmitSchema = z.discriminatedUnion('kind', [
    commandRequest('processForceQuit', ProcessForceQuitArgsSchema).extend(idempotencyKey),
    commandRequest('processAction', ProcessActionArgsSchema).extend(idempotencyKey),
    commandRequest('processDetails', ProcessDetailsArgsSchema).extend(idempotencyKey),
    commandRequest('workloadAction', WorkloadActionArgsSchema).extend(idempotencyKey),
    commandRequest('workloadLogs', WorkloadLogsArgsSchema).extend(idempotencyKey),
    commandRequest('selfUpdate', SelfUpdateArgsSchema).extend(idempotencyKey),
    commandRequest('startupItemAction', StartupItemActionArgsSchema).extend(idempotencyKey),
    reservedRequest.extend(idempotencyKey),
])
export type ControlCommandSubmit = z.infer<typeof ControlCommandSubmitSchema>

/** Lifecycle of a persisted command. */
export const ControlJobStateSchema = z.enum([
    'queued',
    'sent',
    'acked',
    'running',
    'succeeded',
    'failed',
    'expired',
    'cancelled',
])
export type ControlJobState = z.infer<typeof ControlJobStateSchema>

/** States after which a command never changes again, apart from a late result of a timed out command. */
export const TERMINAL_JOB_STATES = ['succeeded', 'failed', 'expired', 'cancelled'] as const

/** Outcome an agent reports for a command it executed or refused. */
export const ControlResultStatusSchema = z.enum(['succeeded', 'failed', 'unavailable', 'denied', 'expired'])
export type ControlResultStatus = z.infer<typeof ControlResultStatusSchema>

const failure = z.object({ code: z.string().min(1).max(64), message: z.string().max(512) })
const resultOutput = z.object({
    logs: z.string().max(CONTROL_LOG_MAX_CHARS).optional(),
    benchmark: z.unknown().optional(),
    cleanup: z.unknown().optional(),
    processAction: z.unknown().optional(),
    startupItemAction: z.unknown().optional(),
    processDetails: z.unknown().optional(),
})

const resume = z.object({
    inflight: z.array(commandId).max(CONTROL_RESUME_MAX_INFLIGHT).default([]),
    unconfirmed: z.array(commandId).max(CONTROL_RESUME_MAX_UNCONFIRMED).default([]),
})

/** First message of every connection. `resume` lists commands the agent still holds or has not delivered results for. */
export const HelloMessageSchema = z.object({
    ...envelope('hello'),
    agentVersion: z.string().trim().min(1).max(64),
    capabilities: AgentCapabilitiesSchema.optional(),
    resume: resume.optional(),
    features: z.array(z.string().min(1).max(32)).max(CONTROL_MAX_FEATURES).optional(),
})

/** Sent whenever the local policy changes. The latest report replaces the previous one. */
export const CapabilitiesMessageSchema = z.object({
    ...envelope('capabilities'),
    capabilities: AgentCapabilitiesSchema,
})

/** Agent heartbeat. A `policyRevision` that differs from the stored one makes the server ask for a resync. */
export const PingMessageSchema = z.object({
    ...envelope('ping'),
    nonce: z.string().max(64).optional(),
    policyRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
})

/** Receipt of a command: `accepted` once validated and queued locally, `running` once execution began. */
export const AckMessageSchema = z.object({
    ...envelope('ack'),
    commandId,
    status: z.enum(['accepted', 'running']),
})

/** Final outcome of a command. Safe to repeat: the server keeps the first terminal result. */
export const ResultMessageSchema = z.object({
    ...envelope('result'),
    commandId,
    status: ControlResultStatusSchema,
    output: resultOutput.optional(),
    error: failure.optional(),
})

/** Agent side problem report, optionally bound to a command the agent could not even attempt. */
export const AgentErrorMessageSchema = z.object({
    ...envelope('error'),
    commandId: commandId.optional(),
    code: z.string().min(1).max(64),
    message: z.string().max(512),
})

/** Log lines of an open stream, at most one frame (65 536 bytes) per message. */
export const LogChunkMessageSchema = z.object({ ...envelope('logChunk'), ...logChunkFields })

/** The agent ends a stream by itself: the source finished, vanished or may not be read. */
export const AgentLogEndMessageSchema = z.object({ ...envelope('logEnd'), ...agentLogEndFields })

export const AgentMessageSchema = z.discriminatedUnion('type', [
    HelloMessageSchema,
    CapabilitiesMessageSchema,
    PingMessageSchema,
    AckMessageSchema,
    ResultMessageSchema,
    AgentErrorMessageSchema,
    LogChunkMessageSchema,
    AgentLogEndMessageSchema,
])
export type AgentMessage = z.infer<typeof AgentMessageSchema>
export type HelloMessage = z.infer<typeof HelloMessageSchema>
export type ResultMessage = z.infer<typeof ResultMessageSchema>
export type LogChunkMessage = z.infer<typeof LogChunkMessageSchema>
export type AgentLogEndMessage = z.infer<typeof AgentLogEndMessageSchema>

/** Reply to `hello`, carrying heartbeat, reconnect and limit guidance. */
export const WelcomeMessageSchema = z.object({
    ...envelope('welcome'),
    connectionId: z.uuid(),
    serverTime: timestamp,
    heartbeatIntervalMs: z.number().int().positive(),
    heartbeatTimeoutMs: z.number().int().positive(),
    reconnect: z.object({
        minDelayMs: z.number().int().positive(),
        maxDelayMs: z.number().int().positive(),
        multiplier: z.number().positive(),
        jitterRatio: z.number().min(0).max(1),
    }),
    limits: z.object({
        maxMessageBytes: z.number().int().positive(),
        maxInflightCommands: z.number().int().positive(),
    }),
})

/** Reply to `ping`. `resync` asks the agent to send a fresh `capabilities` message. */
export const PongMessageSchema = z.object({
    ...envelope('pong'),
    nonce: z.string().max(64).optional(),
    serverTime: timestamp,
    resync: z.boolean().optional(),
})

/** Confirms that the result of a command is persisted. Repeated results get the same confirmation. */
export const StoredMessageSchema = z.object({
    ...envelope('stored'),
    commandId,
    state: ControlJobStateSchema,
})

/** Stable protocol error codes of server messages. */
export const ControlErrorCodeSchema = z.enum([
    'invalidMessage',
    'unsupportedVersion',
    'notReady',
    'duplicateHello',
    'rateLimited',
    'unknownCommand',
    'commandRejected',
    'internal',
])
export type ControlErrorCode = z.infer<typeof ControlErrorCodeSchema>

export const ServerErrorMessageSchema = z.object({
    ...envelope('error'),
    code: ControlErrorCodeSchema,
    message: z.string().max(512),
    commandId: commandId.optional(),
})

const commandBase = {
    ...envelope('command'),
    id: commandId,
    issuedAt: timestamp,
    expiresAt: timestamp,
    timeoutMs: z.number().int().positive(),
    attempt: z.number().int().min(1),
}

/** A command for the agent. The agent must refuse it after `expiresAt` and deduplicate it by `id`. */
export const CommandMessageSchema = z.discriminatedUnion('kind', [
    z.object({ ...commandBase, kind: z.literal('processForceQuit'), args: ProcessForceQuitArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('processAction'), args: ProcessActionArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('processDetails'), args: ProcessDetailsArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('workloadAction'), args: WorkloadActionArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('workloadLogs'), args: WorkloadLogsArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('selfUpdate'), args: SelfUpdateArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('runBenchmark'), args: RunBenchmarkArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('cancelBenchmark'), args: CancelBenchmarkArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('cleanup'), args: CleanupArgsSchema }),
    z.object({ ...commandBase, kind: z.literal('startupItemAction'), args: StartupItemActionArgsSchema }),
])
export type CommandMessage = z.infer<typeof CommandMessageSchema>

/** Asks a log stream capable agent to start sending the lines of one workload. */
export const LogSubscribeMessageSchema = z.object({ ...envelope('logSubscribe'), ...logSubscribeFields })

/** The server closes a stream: the window ended, the permission was revoked or the browser left for good. */
export const ServerLogEndMessageSchema = z.object({ ...envelope('logEnd'), ...serverLogEndFields })

export const ServerMessageSchema = z.union([
    z.discriminatedUnion('type', [
        WelcomeMessageSchema,
        PongMessageSchema,
        StoredMessageSchema,
        ServerErrorMessageSchema,
        LogSubscribeMessageSchema,
        ServerLogEndMessageSchema,
    ]),
    CommandMessageSchema,
])
export type ServerMessage = z.infer<typeof ServerMessageSchema>
export type WelcomeMessage = z.infer<typeof WelcomeMessageSchema>
export type LogSubscribeMessage = z.infer<typeof LogSubscribeMessageSchema>
export type ServerLogEndMessage = z.infer<typeof ServerLogEndMessageSchema>

/** Public view of a persisted command. */
export const ControlCommandStatusSchema = z.object({
    id: commandId,
    nodeId: z.uuid(),
    kind: ControlCommandKindSchema,
    state: ControlJobStateSchema,
    createdAt: timestamp,
    expiresAt: timestamp,
    finishedAt: timestamp.optional(),
    failureCode: z.string().max(64).optional(),
})
export type ControlCommandStatus = z.infer<typeof ControlCommandStatusSchema>

/** Capability and connection view of one node. */
export const NodeControlStatusSchema = z.object({
    connected: z.boolean(),
    capabilities: NodeCapabilityStatusSchema,
})
export type NodeControlStatus = z.infer<typeof NodeControlStatusSchema>

/**
 * Maps a command kind to the capability that must be effective on the node before the server sends it.
 *
 * @returns The capability, or `null` for a command that needs none: `cancelBenchmark` only ends work the local
 * policy already allowed to start, so it is sent whenever the control channel is alive, read-only mode included.
 */
export function capabilityForCommand(command: ControlCommandRequest): ControlCapability | null {
    switch (command.kind) {
        case 'processForceQuit':
        case 'processAction':
            return 'processKill'
        case 'processDetails':
            return 'processRead'
        case 'workloadAction':
            return command.args.target.startsWith('workload.kubernetes.') ? 'kubernetesControl' : 'dockerControl'
        case 'workloadLogs':
            return 'logRead'
        case 'selfUpdate':
            return 'updater'
        case 'runBenchmark':
            return benchmarkModeOf(command.args) === 'standard' ? 'benchmark' : 'stress'
        case 'cancelBenchmark':
            return null
        case 'cleanup':
            return 'cleanup'
        case 'startupItemAction':
            return 'serviceControl'
        default: {
            const unreachable: never = command
            return unreachable
        }
    }
}
