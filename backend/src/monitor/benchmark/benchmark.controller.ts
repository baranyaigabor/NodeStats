import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common'
import {
    BenchmarkCompareQuerySchema,
    BenchmarkStartInputSchema,
    type BenchmarkComparison,
    type BenchmarkHistory,
    type BenchmarkRun,
} from '@fullstack-starter/shared'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { parse } from '../monitor.controller.js'
import { BenchmarkService } from './benchmark.service.js'

/** Account API of the benchmark: start a run, cancel it, read the history and compare results. */
@Controller('monitor')
export class BenchmarkController {
    constructor(private readonly benchmarks: BenchmarkService) {}

    @Get('nodes/:id/benchmarks')
    @Header('Cache-Control', 'no-store')
    history(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string): Promise<BenchmarkHistory> {
        return this.benchmarks.history(session.user.id, id)
    }

    @Post('nodes/:id/benchmarks')
    @HttpCode(202)
    @Header('Cache-Control', 'no-store')
    start(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body: unknown,
    ): Promise<BenchmarkRun> {
        return this.benchmarks.start(session.user.id, id, parse(BenchmarkStartInputSchema, body ?? {}))
    }

    @Get('nodes/:id/benchmarks/:runId')
    @Header('Cache-Control', 'no-store')
    run(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('runId', ParseUUIDPipe) runId: string,
    ): Promise<BenchmarkRun> {
        return this.benchmarks.get(session.user.id, id, runId)
    }

    @Post('nodes/:id/benchmarks/:runId/cancel')
    @HttpCode(202)
    @Header('Cache-Control', 'no-store')
    cancel(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('runId', ParseUUIDPipe) runId: string,
    ): Promise<BenchmarkRun> {
        return this.benchmarks.cancel(session.user.id, id, runId)
    }

    @Get('benchmarks/compare')
    @Header('Cache-Control', 'no-store')
    compare(@Session() session: UserSession, @Query() query: unknown): Promise<BenchmarkComparison> {
        return this.benchmarks.compare(session.user.id, parse(BenchmarkCompareQuerySchema, query).runIds)
    }
}
