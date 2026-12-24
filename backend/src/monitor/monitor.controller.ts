import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Headers,
    Header,
    Param,
    ParseUUIDPipe,
    Patch,
    Post,
    Query,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common'
import { AllowAnonymous, OptionalAuth, Session, type UserSession } from '@thallesp/nestjs-better-auth'
import {
    MonitorBackfillRequestSchema,
    MonitorIdentitySchema,
    MonitorMetricSchema,
    MonitorSampleSchema,
    MonitorNodePatchSchema,
    MonitorFolderPatchSchema,
    MonitorHistoryQuerySchema,
    MonitorTaskTargetSchema,
    ProcessActionArgsSchema,
    StartupItemActionArgsSchema,
    WorkloadActionInputSchema,
    WorkloadTargetSchema,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { MonitorTreeRateLimitGuard } from '../rate-limit/rate-limit.guard.js'
import { MonitorService } from './monitor.service.js'

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid request')
    return result.data
}
const name = MonitorIdentitySchema.shape.name
const metricKey = MonitorMetricSchema.shape.key
const percentilesFlag = z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true')

@Controller('monitor')
export class MonitorController {
    constructor(private readonly monitor: MonitorService) {}

    @AllowAnonymous()
    @Post('pair/start')
    start(@Body() body: unknown) {
        return this.monitor.start(parse(MonitorIdentitySchema, body))
    }

    @AllowAnonymous()
    @Post('pair/poll')
    poll(@Body() body: unknown) {
        return this.monitor.poll(parse(z.object({ secret: z.string().length(43) }), body).secret)
    }

    @Post('pair/approve')
    approve(@Session() session: UserSession, @Body() body: unknown) {
        const { code } = parse(
            z.object({
                code: z
                    .string()
                    .max(32)
                    .transform((value) => value.replace(/[\s-]/g, '').toUpperCase())
                    .pipe(z.string().length(8)),
            }),
            body,
        )
        return this.monitor.approve(session.user.id, code)
    }

    @AllowAnonymous()
    @Post('samples')
    ingest(@Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
        return this.monitor.ingest(authorization, parse(MonitorSampleSchema, body))
    }

    @AllowAnonymous()
    @Post('samples/backfill')
    backfill(@Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
        return this.monitor.backfill(authorization, parse(MonitorBackfillRequestSchema, body))
    }

    // Let the quota guard count anonymous requests before this handler returns 401.
    @OptionalAuth()
    @UseGuards(MonitorTreeRateLimitGuard)
    @Get('tree')
    tree(@Session() session: UserSession | null, @Query('summary') summary: unknown) {
        if (!session) throw new UnauthorizedException()
        return this.monitor.tree(session.user.id, parse(z.enum(['1']).optional(), summary) === '1')
    }

    @Post('folders')
    createFolder(@Session() session: UserSession, @Body() body: unknown) {
        return this.monitor.createFolder(session.user.id, parse(z.object({ name }), body).name)
    }

    @Patch('folders/:id')
    updateFolder(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.monitor.updateFolder(session.user.id, id, parse(MonitorFolderPatchSchema, body))
    }

    @Delete('folders/:id')
    deleteFolder(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.monitor.remove(session.user.id, id, 'monitor_folder')
    }

    @Patch('nodes/:id')
    updateNode(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.monitor.updateNode(session.user.id, id, parse(MonitorNodePatchSchema, body))
    }

    @Delete('nodes/:id')
    deleteNode(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.monitor.remove(session.user.id, id, 'monitor_node')
    }

    @Get('nodes/:id/tasks')
    tasks(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.monitor.tasks(session.user.id, id)
    }

    @Post('nodes/:id/tasks/force-quit')
    forceQuit(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.monitor.forceQuit(session.user.id, id, parse(MonitorTaskTargetSchema, body))
    }

    @Post('nodes/:id/tasks/action')
    processAction(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.monitor.processAction(session.user.id, id, parse(ProcessActionArgsSchema, body))
    }

    @Get('nodes/:id/startup-items/control')
    @Header('Cache-Control', 'no-store')
    startupItemsControl(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.monitor.startupItemsControl(session.user.id, id)
    }

    @Post('nodes/:id/startup-items/action')
    startupItemAction(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.monitor.startupItemAction(session.user.id, id, parse(StartupItemActionArgsSchema, body))
    }

    @Get('nodes/:id/startup-items/actions/:commandId')
    @Header('Cache-Control', 'no-store')
    startupItemActionStatus(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('commandId', ParseUUIDPipe) commandId: string,
    ) {
        return this.monitor.startupItemActionStatus(session.user.id, id, commandId)
    }

    @Post('nodes/:id/tasks/details')
    processDetails(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.monitor.processDetails(session.user.id, id, parse(MonitorTaskTargetSchema, body))
    }

    @Get('nodes/:id/tasks/details/:commandId')
    @Header('Cache-Control', 'no-store')
    processDetailsStatus(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('commandId', ParseUUIDPipe) commandId: string,
    ) {
        return this.monitor.processDetailsStatus(session.user.id, id, commandId)
    }

    @Get('nodes/:id/workload-actions')
    @Header('Cache-Control', 'no-store')
    workloadActions(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Query('target') target: unknown,
    ) {
        return this.monitor.workloadActions(session.user.id, id, parse(WorkloadTargetSchema, target))
    }

    @Post('nodes/:id/workload-actions')
    requestWorkloadAction(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body: unknown,
    ) {
        return this.monitor.requestWorkloadAction(session.user.id, id, parse(WorkloadActionInputSchema, body))
    }

    @Get('nodes/:id/live')
    live(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.monitor.live(session.user.id, id)
    }

    @Get('nodes/:id/history')
    history(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Query('range') range: unknown,
        @Query('from') from: unknown,
        @Query('to') to: unknown,
        @Query('key') key: unknown,
        @Query('percentiles') percentiles: unknown,
    ) {
        return this.monitor.history(
            session.user.id,
            id,
            parse(MonitorHistoryQuerySchema, { range, from, to }),
            parse(metricKey.default('cpu.usage'), key),
            parse(percentilesFlag, percentiles),
        )
    }

    @Get('nodes/:id/history/batch')
    batchHistory(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Query('range') range: unknown,
        @Query('from') from: unknown,
        @Query('to') to: unknown,
        @Query('keys') keys: unknown,
        @Query('percentiles') percentiles: unknown,
    ) {
        const requested = parse(
            z
                .string()
                .max(5304)
                .transform((value) => value.split(','))
                .pipe(z.array(metricKey).min(1).max(24)),
            keys,
        )
        return this.monitor.series(
            session.user.id,
            id,
            parse(MonitorHistoryQuerySchema, { range, from, to }),
            [...new Set(requested)],
            parse(percentilesFlag, percentiles),
        )
    }
}
