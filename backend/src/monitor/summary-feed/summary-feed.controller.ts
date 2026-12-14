import { Controller, Get, Query, Req, Res } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { summaryFeedQuerySchema } from '@fullstack-starter/shared'
import type { Request, Response } from 'express'
import { parse } from '../monitor.controller.js'
import type { FeedSink } from './summary-feed-connection.js'
import { SummaryFeedService } from './summary-feed.service.js'

const STREAM_HEADERS = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
} as const

/**
 * Adapts an HTTP response to a feed sink. The headers go out with the first write, so a request that is refused before
 * anything is sent still gets a normal error response.
 *
 * @param response Response of the stream.
 * @returns The sink that writes to the response.
 */
export function responseSink(
    response: Pick<Response, 'writeHead' | 'write' | 'end' | 'on' | 'flushHeaders'>,
): FeedSink {
    let started = false
    return {
        write(chunk) {
            if (!started) {
                started = true
                response.writeHead(200, STREAM_HEADERS)
                response.flushHeaders()
            }
            return response.write(chunk)
        },
        end: () => void response.end(),
        onDrain: (listener) => void response.on('drain', listener),
    }
}

/** Account bound live summary of the nodes, delivered as Server-Sent Events next to `GET /monitor/tree?summary=1`. */
@Controller('monitor')
export class SummaryFeedController {
    constructor(private readonly feed: SummaryFeedService) {}

    /**
     * Streams a snapshot of the account's nodes and then versioned changes. The summary API stays the initial load and
     * the fallback. The stream ends when the session expires, after five minutes at most or when the client leaves.
     */
    @Get('summary-feed')
    async stream(
        @Session() session: UserSession,
        @Query() query: unknown,
        @Req() request: Request,
        @Res() response: Response,
    ): Promise<void> {
        const connection = await this.feed.attach({
            accountId: session.user.id,
            selection: parse(summaryFeedQuerySchema, query),
            sessionExpiresAt: session.session.expiresAt?.getTime(),
            sink: responseSink(response),
        })
        request.socket.setTimeout(0)
        response.on('close', () => connection.close())
    }
}
