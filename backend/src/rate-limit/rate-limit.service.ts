import { Injectable } from '@nestjs/common'
import { CacheService } from '../cache/cache.service.js'

@Injectable()
export class RateLimitService {
    constructor(private readonly cacheService: CacheService) {}

    get windowSeconds() {
        return Number(process.env.RATE_LIMIT_WINDOW_SECONDS || 60)
    }

    async consume(key: string, limitOverride?: number) {
        const limit = limitOverride ?? Number(process.env.RATE_LIMIT_MAX_REQUESTS || 120)
        const state = await this.cacheService.consumeRollingWindow(key, this.windowSeconds, limit)

        return {
            ...state,
            limit,
        }
    }
}
