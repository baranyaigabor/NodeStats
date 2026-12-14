import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Header,
    Param,
    ParseUUIDPipe,
    Post,
    Put,
    Query,
} from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { EnergyQuerySchema, EnergySourceInputSchema, EnergyTariffInputSchema } from '@fullstack-starter/shared'
import type { z } from 'zod'
import { EnergyService } from './energy.service.js'
import { TariffService } from './tariff.service.js'

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid request')
    return result.data
}

/** HTTP surface of the energy accounting: tariff periods, per node and account energy and cost, and the source. */
@Controller('monitor')
export class EnergyController {
    constructor(
        private readonly energy: EnergyService,
        private readonly tariffs: TariffService,
    ) {}

    @Get('energy/tariffs')
    @Header('Cache-Control', 'no-store')
    async listTariffs(@Session() session: UserSession) {
        return { tariffs: await this.tariffs.list(session.user.id) }
    }

    @Post('energy/tariffs')
    @Header('Cache-Control', 'no-store')
    createTariff(@Session() session: UserSession, @Body() body: unknown) {
        return this.tariffs.create(session.user.id, parse(EnergyTariffInputSchema, body))
    }

    @Put('energy/tariffs/:id')
    @Header('Cache-Control', 'no-store')
    updateTariff(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.tariffs.update(session.user.id, id, parse(EnergyTariffInputSchema, body))
    }

    @Delete('energy/tariffs/:id')
    @Header('Cache-Control', 'no-store')
    async deleteTariff(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        await this.tariffs.remove(session.user.id, id)
        return { ok: true as const }
    }

    @Get('energy')
    @Header('Cache-Control', 'no-store')
    accountEnergy(@Session() session: UserSession, @Query() query: unknown) {
        return this.energy.accountEnergy(session.user.id, parse(EnergyQuerySchema, query))
    }

    @Get('nodes/:id/energy')
    @Header('Cache-Control', 'no-store')
    nodeEnergy(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.energy.nodeEnergy(session.user.id, id, parse(EnergyQuerySchema, query))
    }

    @Put('nodes/:id/energy/source')
    @Header('Cache-Control', 'no-store')
    setSource(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.energy.setSource(session.user.id, id, parse(EnergySourceInputSchema, body).key)
    }
}
