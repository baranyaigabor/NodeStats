import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { UpdateJobController } from './update-job.controller.js'
import { UpdateJobService } from './update-job.service.js'

/** The account facing view of remote agent updates. */
@Module({
    imports: [DatabaseModule],
    controllers: [UpdateJobController],
    providers: [UpdateJobService],
})
export class UpdateJobModule {}
