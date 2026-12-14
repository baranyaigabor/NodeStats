import type { MonitorMetric, WorkloadActionInput } from '@fullstack-starter/shared'

/** True when the reported inventory offers the operation for the target, taking the collector's control flag into account. */
export function eligibleWorkload(metrics: MonitorMetric[], { target, operation }: WorkloadActionInput) {
    const marker = metrics.find((metric) => metric.key === target + '.present')
    if (!marker) return false
    const control = metrics.some((metric) => metric.key === target + '.control' && metric.value === 1)
    if (target.startsWith('workload.docker.')) {
        switch (marker.scope) {
            case 'Docker runtime':
                return control && operation !== 'logs'
            case 'Docker Compose project':
                return control && Boolean(marker.composeProject)
            case 'Docker service':
                return control && Boolean(marker.composeProject && marker.composeService)
            default:
                return marker.scope === 'Workload inventory' || marker.scope === undefined
        }
    }
    if (!target.startsWith('workload.kubernetes.')) return false
    switch (marker.scope) {
        case 'Kubernetes cluster':
            return control && operation !== 'logs'
        case 'Kubernetes deployment':
            return true
        case 'Workload inventory':
        case undefined:
            return operation === 'logs' || (operation === 'restart' && control)
        default:
            return false
    }
}
