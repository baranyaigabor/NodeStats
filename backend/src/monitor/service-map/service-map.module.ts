import { Module } from '@nestjs/common'
import { DatabaseModule } from '../../database/database.module.js'
import { ServiceMapController } from './service-map.controller.js'
import { ServiceMapReadService } from './service-map-read.service.js'
import { ServiceMapSink } from './service-map-sink.js'
import { ServiceMapStore } from './service-map-store.js'

/** The service map: the sink of the `serviceMap` section, its store and the read API. */
@Module({
    imports: [DatabaseModule],
    controllers: [ServiceMapController],
    providers: [ServiceMapStore, ServiceMapSink, ServiceMapReadService],
})
export class ServiceMapModule {}
