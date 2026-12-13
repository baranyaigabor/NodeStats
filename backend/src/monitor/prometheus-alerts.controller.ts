import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Header,
    Param,
    ParseUUIDPipe,
    Patch,
    Post,
} from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { parsePrometheusAlertRule } from '@fullstack-starter/shared/prometheus-alerts'
import { PrometheusAlertsService } from './prometheus-alerts.service.js'

@Controller('monitor/prometheus/alerts')
export class PrometheusAlertsController {
    constructor(private readonly alerts: PrometheusAlertsService) {}

    @Get()
    @Header('Cache-Control', 'no-store')
    list(@Session() session: UserSession) {
        return this.alerts.list(session.user.id)
    }

    @Post()
    create(@Session() session: UserSession, @Body() input: unknown) {
        return this.alerts.create(session.user.id, parseRule(input))
    }

    @Patch(':id')
    update(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() input: unknown) {
        return this.alerts.update(session.user.id, id, parseRule(input))
    }

    @Delete(':id')
    remove(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.alerts.remove(session.user.id, id)
    }
}

function parseRule(input: unknown) {
    try {
        return parsePrometheusAlertRule(input)
    } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'Invalid Prometheus alert.')
    }
}
