import { Module } from '@nestjs/common'
import { DiscoveryModule } from '@nestjs/core'
import { DatabaseModule } from '../../database/database.module.js'
import { ControlModule } from '../control/control.module.js'
import { CapabilitiesSink } from './capabilities-sink.js'
import { ProcessSampleSink } from './process-sample-sink.js'
import { ProcessSampleStore } from './process-sample-store.js'
import { SampleSectionDiscovery, SampleSectionRegistry } from './section-sink.js'

/** The sample section registry with the built-in sinks. A package adds a section by listing its sink here. */
@Module({
    imports: [DiscoveryModule, DatabaseModule, ControlModule],
    providers: [SampleSectionRegistry, SampleSectionDiscovery, CapabilitiesSink, ProcessSampleSink, ProcessSampleStore],
    exports: [SampleSectionRegistry, ProcessSampleStore],
})
export class SectionsModule {}
