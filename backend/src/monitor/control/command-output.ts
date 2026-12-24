import { Injectable, Logger } from '@nestjs/common'
import type { PoolClient } from 'pg'
import type { SupportedCommandKind } from '@fullstack-starter/shared'
import type { CommandRecord } from './command-types.js'

/** Structured output a finished command may carry besides its log text. Each kind validates its own part. */
export type CommandOutput = {
    benchmark?: unknown
    cleanup?: unknown
    processAction?: unknown
    startupItemAction?: unknown
    processDetails?: unknown
}

/** A command whose final result was just stored, together with the output and the log text the agent attached to it. */
export type FinishedCommand = { record: CommandRecord; output: CommandOutput | undefined; logs: string | undefined }

/** Takes the output of finished commands of the kinds it names, inside the transaction that stored the result. */
export interface CommandOutputHandler {
    readonly kinds: readonly SupportedCommandKind[]
    handle(client: PoolClient, finished: FinishedCommand): Promise<void>
}

const SAVEPOINT = 'command_output'

/**
 * Routes the output of finished commands to the domain that owns the kind. A handler runs in a savepoint of the
 * transaction that stored the result: a failing handler never loses the command result, it only loses its own
 * changes, and the domain settles from the stored command state afterwards.
 */
@Injectable()
export class CommandOutputRegistry {
    private readonly logger = new Logger(CommandOutputRegistry.name)
    private readonly handlers = new Map<SupportedCommandKind, CommandOutputHandler>()

    /** Registers a handler. A kind has at most one. */
    register(handler: CommandOutputHandler): void {
        for (const kind of handler.kinds) {
            if (this.handlers.has(kind)) throw new Error(`The command kind ${kind} already has an output handler`)
            this.handlers.set(kind, handler)
        }
    }

    /** Hands a finished command to the handler of its kind. Commands without a handler are ignored. */
    async deliver(client: PoolClient, finished: FinishedCommand): Promise<void> {
        const handler = this.handlers.get(finished.record.kind)
        if (!handler) return
        await client.query(`SAVEPOINT ${SAVEPOINT}`)
        try {
            await handler.handle(client, finished)
            await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
        } catch (error) {
            await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
            this.logger.warn(
                `Output of ${finished.record.kind} command ${finished.record.id} was dropped: ${
                    error instanceof Error ? error.message : 'unknown error'
                }`,
            )
        }
    }
}
