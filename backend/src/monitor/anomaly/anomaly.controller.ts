import { BadRequestException, Body, Controller, Delete, Get, Header, Param, Post, Put, Query } from '@nestjs/common'
import {
    memoryGrowthConfigInputSchema,
    memorySuspectsQuerySchema,
    processWatchInputSchema,
    type MemoryGrowthConfig,
    type MemoryGrowthSuspects,
    type ProcessWatch,
} from '@fullstack-starter/shared'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { z } from 'zod'
import { AnomalyRulesService } from './anomaly-rules.service.js'
import { AnomalyService } from './anomaly.service.js'

const watchId = z.uuid()

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid request.')
    return result.data
}

/** Account API of the memory growth rule, its suspects and the watched processes. */
@Controller('monitor/anomaly')
export class AnomalyController {
    constructor(
        private readonly rules: AnomalyRulesService,
        private readonly anomalies: AnomalyService,
    ) {}

    @Get('config')
    @Header('Cache-Control', 'no-store')
    getConfig(@Session() session: UserSession): Promise<MemoryGrowthConfig> {
        return this.rules.get(session.user.id)
    }

    @Put('config')
    @Header('Cache-Control', 'no-store')
    updateConfig(@Session() session: UserSession, @Body() input: unknown): Promise<MemoryGrowthConfig> {
        return this.rules.update(session.user.id, parse(memoryGrowthConfigInputSchema, input))
    }

    @Get('suspects')
    @Header('Cache-Control', 'no-store')
    suspects(@Session() session: UserSession, @Query() query: unknown): Promise<MemoryGrowthSuspects> {
        const { nodeId } = parse(memorySuspectsQuerySchema, query)
        return this.anomalies.suspects(session.user.id, nodeId)
    }

    @Get('watches')
    @Header('Cache-Control', 'no-store')
    watches(@Session() session: UserSession): Promise<{ watches: ProcessWatch[] }> {
        return this.anomalies.watches(session.user.id)
    }

    @Post('watches')
    @Header('Cache-Control', 'no-store')
    watch(@Session() session: UserSession, @Body() input: unknown): Promise<ProcessWatch> {
        return this.anomalies.watch(session.user.id, parse(processWatchInputSchema, input))
    }

    @Delete('watches/:id')
    @Header('Cache-Control', 'no-store')
    unwatch(@Session() session: UserSession, @Param('id') id: string): Promise<{ ok: true }> {
        return this.anomalies.unwatch(session.user.id, parse(watchId, id))
    }
}
