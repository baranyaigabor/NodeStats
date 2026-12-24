import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common'
import {
    CleanupApprovalInputSchema,
    CleanupDryRunInputSchema,
    CleanupProtectionInputSchema,
    CleanupRetryInputSchema,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupJobList,
    type CleanupProtection,
    type CleanupProtectionList,
} from '@fullstack-starter/shared'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { parse } from '../monitor.controller.js'
import { CleanupService } from './cleanup.service.js'

/** Account API of the cleanup wizard: read the inventory, dry run a selection, approve it and retry failures. */
@Controller('monitor/nodes/:id/cleanup')
export class CleanupController {
    constructor(private readonly cleanup: CleanupService) {}

    @Get('inventory')
    @Header('Cache-Control', 'no-store')
    inventory(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string): Promise<CleanupInventoryView> {
        return this.cleanup.inventory(session.user.id, id)
    }

    @Get('protections')
    @Header('Cache-Control', 'no-store')
    protections(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
    ): Promise<CleanupProtectionList> {
        return this.cleanup.protections(session.user.id, id)
    }

    @Post('protections')
    @HttpCode(201)
    @Header('Cache-Control', 'no-store')
    addProtection(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body: unknown,
    ): Promise<CleanupProtection> {
        return this.cleanup.addProtection(session.user.id, id, parse(CleanupProtectionInputSchema, body))
    }

    @Delete('protections/:protectionId')
    @HttpCode(204)
    @Header('Cache-Control', 'no-store')
    deleteProtection(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('protectionId', ParseUUIDPipe) protectionId: string,
    ): Promise<void> {
        return this.cleanup.deleteProtection(session.user.id, id, protectionId)
    }

    @Get('jobs')
    @Header('Cache-Control', 'no-store')
    jobs(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string): Promise<CleanupJobList> {
        return this.cleanup.jobs(session.user.id, id)
    }

    @Get('jobs/:jobId')
    @Header('Cache-Control', 'no-store')
    job(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('jobId', ParseUUIDPipe) jobId: string,
    ): Promise<CleanupJob> {
        return this.cleanup.job(session.user.id, id, jobId)
    }

    @Post('dry-runs')
    @HttpCode(202)
    @Header('Cache-Control', 'no-store')
    dryRun(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body: unknown,
    ): Promise<CleanupJob> {
        return this.cleanup.dryRun(session.user.id, id, parse(CleanupDryRunInputSchema, body))
    }

    @Post('approvals')
    @HttpCode(202)
    @Header('Cache-Control', 'no-store')
    approve(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body: unknown,
    ): Promise<CleanupJob> {
        return this.cleanup.approve(session.user.id, id, parse(CleanupApprovalInputSchema, body))
    }

    @Post('jobs/:jobId/retry')
    @HttpCode(202)
    @Header('Cache-Control', 'no-store')
    retry(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('jobId', ParseUUIDPipe) jobId: string,
        @Body() body: unknown,
    ): Promise<CleanupJob> {
        return this.cleanup.retry(session.user.id, id, jobId, parse(CleanupRetryInputSchema, body ?? {}))
    }
}
