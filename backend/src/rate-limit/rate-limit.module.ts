import { Module } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { DatabaseModule } from '../database/database.module.js'
import { CacheModule } from '../cache/cache.module.js'
import { NodeQuota } from '../monitor/node-quota.js'
import { RateLimitGuard } from './rate-limit.guard.js'
import { RateLimitService } from './rate-limit.service.js'

@Module({
    imports: [CacheModule, DatabaseModule],
    providers: [
        RateLimitService,
        NodeQuota,
        {
            provide: APP_GUARD,
            useClass: RateLimitGuard,
        },
    ],
    exports: [RateLimitService, NodeQuota],
})
export class RateLimitModule {}
