import { Module } from '@nestjs/common'
import { DiscoveryModule } from '@nestjs/core'
import { DatabaseModule } from '../../database/database.module.js'
import { ControlModule } from '../control/control.module.js'
import { CapabilitiesSink } from './capabilities-sink.js'
import { SectionDrops } from './section-drops.js'
import { OptInGate } from './opt-in-gate.js'
import { SectionMaintenance } from './section-maintenance.js'
import { SECTION_POLICY, sectionPolicyFromEnvironment } from './section-policy.js'
import { SectionReader } from './section-reader.js'
import { SampleSectionDiscovery, SampleSectionRegistry } from './section-sink.js'
import { SectionStore } from './section-store.js'
import { SectionsController } from './sections.controller.js'

/**
 * The sample section registry, the generic section store with its read API and retention, and the built-in
 * sinks. A package adds a typed section by listing its sink here or by adding a schema to `SAMPLE_SECTION_SCHEMAS`.
 */
@Module({
    imports: [DiscoveryModule, DatabaseModule, ControlModule],
    controllers: [SectionsController],
    providers: [
        { provide: SECTION_POLICY, useFactory: () => sectionPolicyFromEnvironment(process.env) },
        SectionDrops,
        SectionStore,
        OptInGate,
        SectionReader,
        SectionMaintenance,
        SampleSectionRegistry,
        SampleSectionDiscovery,
        CapabilitiesSink,
    ],
    exports: [SampleSectionRegistry, SectionStore, SectionReader, SectionDrops, OptInGate],
})
export class SectionsModule {}
