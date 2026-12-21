import { FAN_COUNT_KEY, FAN_METRIC_UNIT, parseFanMetricKey, type FanMetricField } from './monitor-health.js'
import type { MonitorMetric } from './monitor.js'

// Export only fixed metric names and units. Collector metadata can contain hostnames,
// paths, process arguments and workload names and must never become scrape labels.
const gauges = [
    ['cpu.usage', '%', 'cpu_utilization_percent'],
    ['memory.usage', '%', 'memory_utilization_percent'],
    ['memory.used', 'B', 'memory_used_bytes'],
    ['memory.total', 'B', 'memory_total_bytes'],
    ['memory.swap', 'B', 'swap_used_bytes'],
    ['network.download', 'B/s', 'network_receive_bytes_per_second'],
    ['network.upload', 'B/s', 'network_transmit_bytes_per_second'],
    ['memory.pressure', '%', 'memory_psi_some_avg10_percent'],
    ['memory.pressure.level', 'level', 'memory_pressure_level'],
    ['memory.swap.in', 'B/s', 'swap_in_bytes_per_second'],
    ['memory.swap.out', 'B/s', 'swap_out_bytes_per_second'],
    ['gpu.usage', '%', 'gpu_utilization_percent'],
    ['gpu.metal.fps', 'FPS', 'metal_frames_per_second'],
    ['system.uptime', 's', 'uptime_seconds'],
    [FAN_COUNT_KEY, 'fans', 'fan_count'],
] as const

const deviceGauges = new Map<string, [string, string]>([
    ['gpu.usage', ['%', 'gpu_device_utilization_percent']],
    ['gpu.memory_busy', ['%', 'gpu_memory_bus_utilization_percent']],
    ['gpu.renderer', ['%', 'gpu_renderer_utilization_percent']],
    ['gpu.tiler', ['%', 'gpu_tiler_utilization_percent']],
    ['gpu.vram_used', ['B', 'gpu_vram_used_bytes']],
    ['gpu.vram_total', ['B', 'gpu_vram_total_bytes']],
    ['gpu.memory', ['B', 'gpu_memory_used_bytes']],
    ['gpu.allocated', ['B', 'gpu_memory_allocated_bytes']],
    ['storage.latency.read', ['ms', 'disk_read_latency_milliseconds']],
    ['storage.latency.write', ['ms', 'disk_write_latency_milliseconds']],
    ['storage.read', ['B/s', 'disk_read_bytes_per_second']],
    ['storage.write', ['B/s', 'disk_write_bytes_per_second']],
    ['network.rx', ['B/s', 'interface_receive_bytes_per_second']],
    ['network.tx', ['B/s', 'interface_transmit_bytes_per_second']],
    ['network.rx_errors', ['events/s', 'interface_receive_errors_per_second']],
    ['network.tx_errors', ['events/s', 'interface_transmit_errors_per_second']],
    ['network.rx_drops', ['events/s', 'interface_receive_drops_per_second']],
    ['network.tx_drops', ['events/s', 'interface_transmit_drops_per_second']],
])

const fanGauges: Readonly<Record<FanMetricField, string>> = {
    rpm: 'fan_speed_rpm',
    min: 'fan_minimum_speed_rpm',
    max: 'fan_maximum_speed_rpm',
}

function fanFamilies(
    readings: ReadonlyMap<string, Pick<MonitorMetric, 'key' | 'unit' | 'value'>>,
    timestamp: number,
): string[] {
    const families = new Map<string, string[]>()
    for (const [key, metric] of readings) {
        const fan = parseFanMetricKey(key)
        if (fan === undefined || metric.unit !== FAN_METRIC_UNIT || !Number.isFinite(metric.value)) continue
        const name = 'nodestats_' + fanGauges[fan.field]
        const family = families.get(name) ?? ['# TYPE ' + name + ' gauge']
        family.push(name + '{fan="' + fan.index + '"} ' + metric.value + ' ' + timestamp)
        families.set(name, family)
    }
    return [...families.values()].flat()
}

export function prometheusSnapshot(
    metrics: Pick<MonitorMetric, 'key' | 'unit' | 'value'>[],
    sampledAt: string | Date | null,
) {
    const timestamp = sampledAt === null ? NaN : new Date(sampledAt).getTime()
    if (!Number.isFinite(timestamp)) return '\n'
    const readings = new Map(metrics.slice(0, 4096).map((m) => [m.key, m]))
    const lines: string[] = []
    for (const [key, unit, suffix] of gauges) {
        const metric = readings.get(key)
        if (metric?.unit !== unit || metric.value === null || !Number.isFinite(metric.value)) continue
        const name = 'nodestats_' + suffix
        lines.push('# TYPE ' + name + ' gauge', name + ' ' + metric.value + ' ' + timestamp)
    }
    const families = new Map<string, string[]>()
    for (const [key, metric] of readings) {
        const match = /^(gpu|storage|network)\.([a-f0-9]{8}|[0-9]{1,3})\.(.+)$/.exec(key)
        if (!match || (match[1] !== 'gpu' && match[2].length !== 8)) continue
        const gauge = deviceGauges.get(match[1] + '.' + match[3])
        if (!gauge || gauge[0] !== metric.unit || !Number.isFinite(metric.value)) continue
        const name = 'nodestats_' + gauge[1]
        const family = families.get(name) ?? ['# TYPE ' + name + ' gauge']
        family.push(name + '{device="' + match[2] + '"} ' + metric.value + ' ' + timestamp)
        families.set(name, family)
    }
    for (const family of families.values()) lines.push(...family)
    lines.push(...fanFamilies(readings, timestamp))
    return lines.join('\n') + '\n'
}
