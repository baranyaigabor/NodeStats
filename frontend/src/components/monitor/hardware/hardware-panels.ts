import { appliesWhenReported } from '../sections/panel-applicability'
import { definePanel } from '../sections/section-types'
import { APPLE_SILICON_SCHEMA, APPLE_SILICON_SECTION, isMacPlatform } from './apple-silicon-model'
import { GPU_DETAILS_SCHEMA, GPU_DETAILS_SECTION, gpuHasContent } from './gpu-model'
import { POWER_SCHEMA, POWER_SECTION, powerHasContent } from './power-device-model'

/** Panel with the chip power and the memory pressure of an Apple Silicon Mac. It exists on macOS only. */
export const appleSiliconPanel = definePanel({
    id: 'apple-silicon',
    title: 'Apple Silicon',
    group: 'power',
    placement: 'node',
    sectionNames: [APPLE_SILICON_SECTION],
    keywords: ['soc', 'chip', 'neural engine', 'ane', 'dram', 'memory pressure', 'm1', 'm2', 'm3', 'm4'],
    order: 30,
    appliesTo: ({ platform, sections }) =>
        isMacPlatform(platform) &&
        appliesWhenReported(sections[APPLE_SILICON_SECTION], APPLE_SILICON_SCHEMA, () => true),
    component: () => import('./AppleSiliconPanel'),
})

/** Panel with one card per graphics adapter and the processes that use it. */
export const gpuDetailsPanel = definePanel({
    id: 'gpu-details',
    title: 'GPU details',
    group: 'gpu',
    placement: 'node',
    sectionNames: [GPU_DETAILS_SECTION],
    keywords: ['vram', 'nvidia', 'amd', 'encoder', 'decoder', 'pcie', 'graphics', 'video memory'],
    order: 20,
    appliesTo: ({ sections }) => appliesWhenReported(sections[GPU_DETAILS_SECTION], GPU_DETAILS_SCHEMA, gpuHasContent),
    component: () => import('./GpuPanel'),
})

/** Panel with the batteries and UPS devices of the host. */
export const batteryPanel = definePanel({
    id: 'battery-ups',
    title: 'Battery and UPS',
    group: 'power',
    placement: 'node',
    sectionNames: [POWER_SECTION],
    keywords: ['ups', 'charge', 'cycles', 'health', 'mains', 'runtime', 'laptop'],
    order: 20,
    appliesTo: ({ sections }) => appliesWhenReported(sections[POWER_SECTION], POWER_SCHEMA, powerHasContent),
    component: () => import('./BatteryPanel'),
})
