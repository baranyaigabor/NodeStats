import { Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Query, Req, Sse } from '@nestjs/common'
import type { MessageEvent } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import type { Request } from 'express'
import type { Observable } from 'rxjs'
import { LogStreamQuerySchema } from '@fullstack-starter/shared'
import { parse } from '../monitor.controller.js'
import { LogStreamManager } from './log-stream-manager.js'
import { SseSubscriber } from './sse-subscriber.js'

const LAST_EVENT_ID_PATTERN = /^\d{1,15}$/

function lastEventIdOf(header: string | undefined): number | undefined {
    return header !== undefined && LAST_EVENT_ID_PATTERN.test(header) ? Number(header) : undefined
}

/**
 * Account facing log stream of a workload as server-sent events. The browser authenticates with its session like
 * for every other endpoint, and `EventSource` reconnects by itself with the `Last-Event-ID` of the last event.
 */
@Controller('monitor')
export class LogsController {
    constructor(private readonly streams: LogStreamManager) {}

    /**
     * Opens a stream for `target`, or resumes the stream `streamId` after a reconnect. The first event is `open`,
     * followed by `log` and `dropped` events that share one gap free sequence, and a final `end` event.
     */
    @Sse('nodes/:id/logs/stream')
    async stream(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Query() query: Record<string, unknown>,
        @Headers('last-event-id') lastEventId: string | undefined,
        @Req() request: Request,
    ): Promise<Observable<MessageEvent>> {
        let release = (): void => undefined
        const subscriber = new SseSubscriber(
            () => request.socket.writableLength,
            () => release(),
        )
        const subscription = await this.streams.attach(
            {
                userId: session.user.id,
                nodeId: id,
                query: parse(LogStreamQuerySchema, query),
                lastEventId: lastEventIdOf(lastEventId),
            },
            subscriber,
        )
        release = subscription.unsubscribe
        return subscriber.events
    }

    /** Ends a stream of the account at once instead of waiting for its window. */
    @Delete('nodes/:id/logs/streams/:streamId')
    @HttpCode(204)
    cancel(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('streamId', ParseUUIDPipe) streamId: string,
    ): void {
        this.streams.cancel(session.user.id, id, streamId)
    }
}
