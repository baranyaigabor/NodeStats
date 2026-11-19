import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Headers,
    Param,
    ParseUUIDPipe,
    Patch,
    Post,
    Query,
} from '@nestjs/common'
import { AllowAnonymous, Session, type UserSession } from '@thallesp/nestjs-better-auth'
import {
    MonitorIdentitySchema,
    MonitorMetricSchema,
    MonitorSampleSchema,
    MonitorNodePatchSchema,
    MonitorFolderPatchSchema,
    MonitorRangeSchema,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { MonitorService } from './monitor.service.js'

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid request')
    return result.data
}
const name = MonitorIdentitySchema.shape.name
const metricKey = MonitorMetricSchema.shape.key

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

    @Get('tree')
    tree(@Session() session: UserSession) {
        return this.monitor.tree(session.user.id)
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

    @Get('nodes/:id/live')
    live(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.monitor.live(session.user.id, id)
    }

    @Get('nodes/:id/history')
    history(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Query('range') range: unknown,
        @Query('key') key: unknown,
    ) {
        return this.monitor.history(
            session.user.id,
            id,
            parse(MonitorRangeSchema, range),
            parse(metricKey.default('cpu.usage'), key),
        )
    }

    @Get('nodes/:id/history/batch')
    batchHistory(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Query('range') range: unknown,
        @Query('keys') keys: unknown,
    ) {
        const requested = parse(
            z
                .string()
                .max(5304)
                .transform((value) => value.split(','))
                .pipe(z.array(metricKey).min(1).max(24)),
            keys,
        )
        return this.monitor.series(session.user.id, id, parse(MonitorRangeSchema, range), [...new Set(requested)])
    }
}
