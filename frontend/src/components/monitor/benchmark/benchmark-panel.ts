import { BenchmarkSectionSchema } from '@fullstack-starter/shared'
import { appliesWhenReported } from '../sections/panel-applicability'
import { definePanel } from '../sections/section-types'

/** Name of the section the agent reports its last benchmark result in. */
export const BENCHMARK_SECTION = 'benchmark'

/**
 * Panel to start, follow, cancel, list, compare and trend benchmark runs. It applies once the host reports the
 * `benchmark` section, and does not declare a required capability, so a host that does not allow benchmarks
 * keeps the history and the disabled start button with the reason. A server node is benchmarked through the
 * server. The local desktop machine is benchmarked through the desktop shell (`localTransport`), also while the
 * app is signed in.
 */
export const benchmarkPanel = definePanel({
    id: 'benchmark',
    title: 'Benchmark',
    group: 'system',
    placement: 'node',
    sectionNames: [BENCHMARK_SECTION],
    keywords: ['benchmark', 'speed test', 'performance', 'cpu', 'disk', 'memory'],
    order: 80,
    requiresServer: true,
    localTransport: true,
    appliesTo: ({ sections }) => appliesWhenReported(sections[BENCHMARK_SECTION], BenchmarkSectionSchema, () => true),
    component: () => import('./BenchmarkPanel'),
})
