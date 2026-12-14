import { Injectable } from '@nestjs/common'
import type { AgentLogEndMessage, LogChunkMessage } from '@fullstack-starter/shared'
import type { AgentConnection } from './agent-connection.js'

/** What the log stream module does with the events of the control channel. */
export interface LogStreamHandler {
    /** Lines of a stream arrived over the connection. */
    chunk(connection: AgentConnection, message: LogChunkMessage): void
    /** The agent ended a stream. */
    end(connection: AgentConnection, message: AgentLogEndMessage): void
    /** The connection of a node closed, so its streams cannot continue. */
    closed(connection: AgentConnection): void
    /** A new capability report of the node was stored, so the permissions of its streams may have changed. */
    capabilitiesChanged(nodeId: string): void
}

/**
 * Hands the log related events of the control channel to the log stream module without the control module
 * depending on it. The module attaches itself at startup. Without a handler the events are ignored.
 */
@Injectable()
export class LogStreamHub implements LogStreamHandler {
    private handler?: LogStreamHandler

    /** Routes all further events to the handler. */
    attach(handler: LogStreamHandler): void {
        this.handler = handler
    }

    /** Stops routing to the handler if it is the attached one. */
    detach(handler: LogStreamHandler): void {
        if (this.handler === handler) this.handler = undefined
    }

    chunk(connection: AgentConnection, message: LogChunkMessage): void {
        this.handler?.chunk(connection, message)
    }

    end(connection: AgentConnection, message: AgentLogEndMessage): void {
        this.handler?.end(connection, message)
    }

    closed(connection: AgentConnection): void {
        this.handler?.closed(connection)
    }

    capabilitiesChanged(nodeId: string): void {
        this.handler?.capabilitiesChanged(nodeId)
    }
}
