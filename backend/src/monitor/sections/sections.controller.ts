import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { SECTION_NAME_PATTERN } from '@fullstack-starter/shared'
import { z } from 'zod'
import { parse } from '../monitor.controller.js'
import { SectionReader } from './section-reader.js'

const SectionNameSchema = z.string().regex(SECTION_NAME_PATTERN)

/** Account facing read endpoints of the latest sections a node reported. */
@Controller('monitor')
export class SectionsController {
    constructor(private readonly reader: SectionReader) {}

    @Get('nodes/:id/sections')
    list(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.reader.list(session.user.id, id)
    }

    @Get('nodes/:id/sections/:name')
    read(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string) {
        return this.reader.read(session.user.id, id, parse(SectionNameSchema, name))
    }
}
