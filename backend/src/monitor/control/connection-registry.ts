import { Injectable } from '@nestjs/common'
import type { AgentConnection } from './agent-connection.js'

/** The live control connections of this process, at most one per node. */
@Injectable()
export class ConnectionRegistry {
    private readonly byNode = new Map<string, AgentConnection>()

    get size(): number {
        return this.byNode.size
    }

    get(nodeId: string): AgentConnection | undefined {
        return this.byNode.get(nodeId)
    }

    all(): AgentConnection[] {
        return [...this.byNode.values()]
    }

    nodeIds(): string[] {
        return [...this.byNode.keys()]
    }

    /** Registers the connection and returns the one it replaced, if any. */
    attach(connection: AgentConnection): AgentConnection | undefined {
        const previous = this.byNode.get(connection.identity.nodeId)
        this.byNode.set(connection.identity.nodeId, connection)
        return previous
    }

    /** Removes the connection. Returns false when it was already replaced by a newer one. */
    detach(connection: AgentConnection): boolean {
        if (this.byNode.get(connection.identity.nodeId) !== connection) return false
        this.byNode.delete(connection.identity.nodeId)
        return true
    }
}
