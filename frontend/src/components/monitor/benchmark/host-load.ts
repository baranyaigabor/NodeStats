import { monitorWorkloads, type MonitorMetric } from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'

/** The processor load from which another load distorts a stress result and the start dialog says so. */
export const BUSY_CPU_PERCENT = 25

/** The network throughput, in bytes per second, from which a host counts as carrying traffic. */
export const TRAFFIC_BYTES_PER_SECOND = 64 * 1024

const CPU_USAGE_KEY = 'cpu.usage'
const NETWORK_KEYS = ['network.download', 'network.upload'] as const

/** What a host is doing right now, read from its live sample. A figure the host did not report is `null`. */
export type HostLoad = {
    cpuPercent: number | null
    runningWorkloads: number
    networkBytesPerSecond: number | null
}

/** One line of the start dialog about the load of the host. `warning` lines ask for a second thought. */
export type HostLoadNotice = { tone: 'warning' | 'info'; text: string }

function valueOf(metrics: readonly MonitorMetric[], key: string): number | null {
    const value = metrics.find((metric) => metric.key === key)?.value
    return value === undefined || value === null || !Number.isFinite(value) ? null : value
}

function networkOf(metrics: readonly MonitorMetric[]): number | null {
    const readings = NETWORK_KEYS.map((key) => valueOf(metrics, key)).filter((value) => value !== null)
    return readings.length === 0 ? null : readings.reduce((sum, value) => sum + value, 0)
}

/**
 * Reads the load of a host out of its live metrics: the processor utilisation, how many containers or services run
 * and how much network traffic the host carries.
 * @param metrics The metrics of the live sample of the host.
 */
export function hostLoadOf(metrics: readonly MonitorMetric[]): HostLoad {
    return {
        cpuPercent: valueOf(metrics, CPU_USAGE_KEY),
        runningWorkloads: monitorWorkloads(metrics).filter((workload) => workload.running && !workload.deployment)
            .length,
        networkBytesPerSecond: networkOf(metrics),
    }
}

/**
 * Whether the host runs containers or services that a load test would disturb: the reason for the production warning.
 * @param load The load of the host.
 */
export function runsWorkloads(load: HostLoad): boolean {
    return load.runningWorkloads > 0
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`
}

function workloadNotice(load: HostLoad): HostLoadNotice {
    const carrying =
        load.networkBytesPerSecond !== null && load.networkBytesPerSecond >= TRAFFIC_BYTES_PER_SECOND
            ? ` and the host carries ${formatBytes(load.networkBytesPerSecond)}/s of network traffic`
            : ''
    return {
        tone: 'warning',
        text: `${plural(load.runningWorkloads, 'container or service runs', 'containers or services run')} on this host${carrying}. The test competes with them for the processor, the memory and the disk, so they slow down and may fail. Do not run it on a production host.`,
    }
}

/**
 * The lines the start dialog shows about the load of the host: the containers and services that run with a production
 * warning, how busy the processor already is, and the plain statement that the host looks idle when it does.
 * @param load The load of the host, or `undefined` when it could not be read.
 */
export function hostLoadNotices(load: HostLoad | undefined): HostLoadNotice[] {
    if (load === undefined) {
        return [
            {
                tone: 'info',
                text: 'The current load of this host could not be read. Check that nothing important runs on it.',
            },
        ]
    }
    const notices: HostLoadNotice[] = []
    if (runsWorkloads(load)) notices.push(workloadNotice(load))
    if (load.cpuPercent !== null && load.cpuPercent >= BUSY_CPU_PERCENT) {
        notices.push({
            tone: 'warning',
            text: `The processor is already ${Math.round(load.cpuPercent)}% busy. That load distorts the result and leaves less headroom.`,
        })
    }
    if (notices.length === 0) {
        const cpu = load.cpuPercent === null ? '' : `, the processor is ${Math.round(load.cpuPercent)}% busy`
        notices.push({ tone: 'info', text: `This host looks idle: no container or service runs${cpu}.` })
    }
    return notices
}
