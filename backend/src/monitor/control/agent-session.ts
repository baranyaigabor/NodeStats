import { Logger } from '@nestjs/common'
import type { RawData } from 'ws'
import {
    CONTROL_PROTOCOL_VERSION,
    ControlCloseCode,
    type AgentMessage,
    type ControlErrorCode,
    type HelloMessage,
    type ServerMessage,
} from '@fullstack-starter/shared'
import type { AgentConnection } from './agent-connection.js'
import { AgentReports } from './agent-reports.js'
import type { ApplyOutcome } from './command-store.js'
import { decodeAgentMessage, errorMessage, welcomeMessage } from './control-codec.js'
import { MAX_PROTOCOL_VIOLATIONS } from './control.constants.js'
import type { LogStreamHandler } from './log-stream-hub.js'

/** Standard WebSocket close code for an unexpected server condition. */
const INTERNAL_ERROR_CLOSE_CODE = 1011

/** What a session needs from the gateway once the agent said hello. */
export type SessionHooks = {
    onReady: (connection: AgentConnection) => Promise<void>
    logs?: LogStreamHandler
}

/**
 * The protocol state machine of one connection: hello first, then capabilities, heartbeats, acknowledgements
 * and results. All inbound messages of a connection run strictly in order.
 */
export class AgentSession {
    private readonly logger = new Logger('ControlSession')
    private violations = 0

    constructor(
        private readonly connection: AgentConnection,
        private readonly reports: AgentReports,
        private readonly hooks: SessionHooks,
    ) {}

    get isReady(): boolean {
        return this.connection.ready
    }

    /** Entry point for one raw frame. Applies the inbound rate limit and the backlog bound, then decodes. */
    receive(data: RawData, isBinary: boolean): void {
        this.connection.touch()
        if (!this.connection.allowInbound()) {
            this.connection.close(ControlCloseCode.rateLimited, 'Too many messages')
            return
        }
        const decoded = decodeAgentMessage(data, isBinary)
        if (!decoded.ok) {
            this.reject(decoded.code, decoded.message)
            return
        }
        const accepted = this.connection.enqueue(() => this.dispatch(decoded.message))
        if (!accepted) this.connection.close(ControlCloseCode.rateLimited, 'Too many pending messages')
    }

    private reject(code: ControlErrorCode, message: string): void {
        if (code === 'unsupportedVersion') {
            this.connection.send(errorMessage(code, message))
            this.connection.close(ControlCloseCode.unsupportedVersion, 'Unsupported protocol version')
            return
        }
        this.violations += 1
        this.connection.send(errorMessage(code, message))
        if (this.violations >= MAX_PROTOCOL_VIOLATIONS) {
            this.connection.close(ControlCloseCode.protocolViolation, 'Too many invalid messages')
        }
    }

    private async dispatch(message: AgentMessage): Promise<void> {
        try {
            if (!this.connection.isOpen) return
            if (message.type !== 'hello' && !this.connection.ready) {
                this.reject('notReady', 'Send hello first')
                return
            }
            await this.handle(message)
        } catch (error) {
            this.logger.warn(`Message ${message.type} failed on node ${this.nodeId}`, error)
            this.connection.send(errorMessage('internal', 'The server could not process the message'))
            if (message.type === 'hello') this.connection.close(INTERNAL_ERROR_CLOSE_CODE, 'Server error')
        }
    }

    private async handle(message: AgentMessage): Promise<void> {
        switch (message.type) {
            case 'hello':
                return this.hello(message)
            case 'capabilities':
                return this.reports.recordCapabilities(this.connection.identity.nodeId, message.capabilities)
            case 'ping':
                return this.ping(message)
            case 'ack':
                return this.acknowledged(
                    message.commandId,
                    await this.reports.acknowledge(this.nodeId, message.commandId, message.status),
                )
            case 'result':
                return this.finished(
                    message.commandId,
                    await this.reports.finish(this.nodeId, {
                        commandId: message.commandId,
                        status: message.status,
                        error: message.error,
                        logs: message.output?.logs,
                        output: message.output,
                    }),
                )
            case 'error':
                return this.agentError(message)
            case 'logChunk':
                return this.hooks.logs?.chunk(this.connection, message)
            case 'logEnd':
                return this.hooks.logs?.end(this.connection, message)
            default: {
                const unreachable: never = message
                return unreachable
            }
        }
    }

    private get nodeId(): string {
        return this.connection.identity.nodeId
    }

    private async hello(message: HelloMessage): Promise<void> {
        if (this.connection.ready) {
            this.connection.send(errorMessage('duplicateHello', 'hello was already received'))
            return
        }
        this.connection.features = new Set(message.features)
        if (message.capabilities) await this.reports.recordCapabilities(this.nodeId, message.capabilities)
        await this.reports.reconcile(this.nodeId, message.resume)
        this.connection.ready = true
        this.connection.send(welcomeMessage(this.connection.id, new Date()))
        for (const stored of await this.reports.storedResults(this.nodeId, message.resume?.unconfirmed ?? [])) {
            this.connection.send(this.storedMessage(stored.id, stored.state))
        }
        await this.hooks.onReady(this.connection)
    }

    private async ping(message: Extract<AgentMessage, { type: 'ping' }>): Promise<void> {
        const resync = message.policyRevision
            ? await this.reports.needsResync(this.nodeId, message.policyRevision)
            : false
        this.connection.send({
            v: CONTROL_PROTOCOL_VERSION,
            type: 'pong',
            serverTime: new Date().toISOString(),
            ...(message.nonce === undefined ? {} : { nonce: message.nonce }),
            ...(resync ? { resync } : {}),
        })
    }

    private acknowledged(commandId: string, outcome: ApplyOutcome): void {
        if (outcome.outcome === 'unknown')
            this.connection.send(errorMessage('unknownCommand', 'Unknown command', commandId))
    }

    private finished(commandId: string, outcome: ApplyOutcome): void {
        if (outcome.outcome === 'unknown') {
            this.connection.send(errorMessage('unknownCommand', 'Unknown command', commandId))
            return
        }
        const state = outcome.record.state
        this.connection.send(this.storedMessage(commandId, state))
    }

    private async agentError(message: Extract<AgentMessage, { type: 'error' }>): Promise<void> {
        this.logger.warn(`Agent of node ${this.nodeId} reported ${message.code}`)
        if (!message.commandId) return
        const outcome = await this.reports.finish(this.nodeId, {
            commandId: message.commandId,
            status: 'failed',
            error: { code: message.code, message: message.message },
        })
        this.finished(message.commandId, outcome)
    }

    private storedMessage(
        commandId: string,
        state: Extract<ServerMessage, { type: 'stored' }>['state'],
    ): ServerMessage {
        return { v: CONTROL_PROTOCOL_VERSION, type: 'stored', commandId, state }
    }
}
