import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { CacheService } from '../cache/cache.service.js'

@Injectable()
export class WorkloadLogCache {
    constructor(private readonly cache: CacheService) {}

    private key() {
        return createHmac('sha256', process.env.BETTER_AUTH_SECRET!).update('nodestats-workload-logs-v1').digest()
    }

    async put(jobId: string, value: string) {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', this.key(), iv).setAAD(Buffer.from(jobId))
        const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
        await this.cache.set(
            'workload:logs:' + jobId,
            Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64'),
            60,
        )
    }

    async get(jobId: string) {
        const encoded = await this.cache.get('workload:logs:' + jobId)
        if (!encoded) return
        const packet = Buffer.from(encoded, 'base64')
        const decipher = createDecipheriv('aes-256-gcm', this.key(), packet.subarray(0, 12))
        decipher.setAAD(Buffer.from(jobId)).setAuthTag(packet.subarray(12, 28))
        return Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]).toString('utf8')
    }
}
