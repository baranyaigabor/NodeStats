import { Logger, type INestApplicationContext } from '@nestjs/common'
import { IoAdapter } from '@nestjs/platform-socket.io'
import { createAdapter } from '@socket.io/redis-adapter'
import { createClient } from 'redis'

/** Socket.IO adapter that fans out events over Redis. A lost connection is logged and retried, never fatal. */
export class RedisIoAdapter extends IoAdapter {
    private readonly logger = new Logger(RedisIoAdapter.name)
    private adapterConstructor?: ReturnType<typeof createAdapter>
    private pubClient?: ReturnType<typeof createClient>
    private subClient?: ReturnType<typeof createClient>

    constructor(
        app: INestApplicationContext,
        private readonly redisUrl: string,
    ) {
        super(app)
    }

    async connectToRedis() {
        const pubClient = createClient({ url: this.redisUrl })
        const subClient = pubClient.duplicate()
        for (const client of [pubClient, subClient]) {
            client.on('error', (error: Error) => this.logger.warn(`Socket.IO Redis error: ${error.message}`))
        }

        await Promise.all([pubClient.connect(), subClient.connect()])
        this.pubClient = pubClient
        this.subClient = subClient
        this.adapterConstructor = createAdapter(pubClient, subClient)
    }

    createIOServer(port: number) {
        const server = super.createIOServer(port)

        if (this.adapterConstructor) {
            server.adapter(this.adapterConstructor)
        }

        return server
    }

    async dispose() {
        await Promise.all(
            [this.pubClient, this.subClient].filter((client) => client?.isOpen).map((client) => client!.quit()),
        )
        await super.dispose()
    }
}
