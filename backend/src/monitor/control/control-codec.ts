import type { RawData } from 'ws'
import {
    AgentMessageSchema,
    CONTROL_HEARTBEAT_INTERVAL_MS,
    CONTROL_HEARTBEAT_TIMEOUT_FACTOR,
    CONTROL_MAX_INFLIGHT_COMMANDS,
    CONTROL_MAX_MESSAGE_BYTES,
    CONTROL_PROTOCOL_VERSION,
    CONTROL_RECONNECT_GUIDANCE,
    type AgentMessage,
    type CommandMessage,
    type ControlErrorCode,
    type ServerMessage,
    type WelcomeMessage,
} from '@fullstack-starter/shared'
import { COMMAND_EXECUTION_TIMEOUT_MS, MAX_ERROR_DETAIL_CHARS } from './control.constants.js'
import type { CommandRecord } from './command-types.js'

/** Outcome of decoding one inbound frame. */
export type Decoded =
    | { ok: true; message: AgentMessage }
    | { ok: false; code: Extract<ControlErrorCode, 'invalidMessage' | 'unsupportedVersion'>; message: string }

function rawText(data: RawData): string {
    if (Buffer.isBuffer(data)) return data.toString('utf8')
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
    return Buffer.from(data).toString('utf8')
}

function declaredVersion(value: unknown): unknown {
    return typeof value === 'object' && value !== null && 'v' in value ? value.v : undefined
}

/** Decodes and validates a text frame. Binary frames and anything that is not a known v1 message are rejected. */
export function decodeAgentMessage(data: RawData, isBinary: boolean): Decoded {
    if (isBinary) return { ok: false, code: 'invalidMessage', message: 'Binary frames are not supported' }
    let json: unknown
    try {
        json = JSON.parse(rawText(data))
    } catch {
        return { ok: false, code: 'invalidMessage', message: 'Message is not valid JSON' }
    }
    const version = declaredVersion(json)
    if (version !== undefined && version !== CONTROL_PROTOCOL_VERSION) {
        return {
            ok: false,
            code: 'unsupportedVersion',
            message: `Protocol version ${CONTROL_PROTOCOL_VERSION} is required`,
        }
    }
    const parsed = AgentMessageSchema.safeParse(json)
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        const where = issue?.path.join('.') || 'message'
        return { ok: false, code: 'invalidMessage', message: `Invalid ${where}`.slice(0, MAX_ERROR_DETAIL_CHARS) }
    }
    return { ok: true, message: parsed.data }
}

/** Serializes a server message to its text frame. */
export function encodeServerMessage(message: ServerMessage): string {
    return JSON.stringify(message)
}

/** Builds the `welcome` message for a freshly authenticated connection. */
export function welcomeMessage(connectionId: string, now: Date): WelcomeMessage {
    return {
        v: CONTROL_PROTOCOL_VERSION,
        type: 'welcome',
        connectionId,
        serverTime: now.toISOString(),
        heartbeatIntervalMs: CONTROL_HEARTBEAT_INTERVAL_MS,
        heartbeatTimeoutMs: CONTROL_HEARTBEAT_INTERVAL_MS * CONTROL_HEARTBEAT_TIMEOUT_FACTOR,
        reconnect: { ...CONTROL_RECONNECT_GUIDANCE },
        limits: { maxMessageBytes: CONTROL_MAX_MESSAGE_BYTES, maxInflightCommands: CONTROL_MAX_INFLIGHT_COMMANDS },
    }
}

/** Builds the `command` message for a delivered command record. */
export function commandMessage(record: CommandRecord): CommandMessage {
    return {
        v: CONTROL_PROTOCOL_VERSION,
        type: 'command',
        id: record.id,
        kind: record.kind,
        args: record.args,
        issuedAt: record.createdAt.toISOString(),
        expiresAt: record.expiresAt.toISOString(),
        timeoutMs: COMMAND_EXECUTION_TIMEOUT_MS[record.kind],
        attempt: record.attempts,
    } as CommandMessage
}

/** Builds a protocol `error` message. */
export function errorMessage(code: ControlErrorCode, message: string, commandId?: string): ServerMessage {
    return { v: CONTROL_PROTOCOL_VERSION, type: 'error', code, message, ...(commandId ? { commandId } : {}) }
}
