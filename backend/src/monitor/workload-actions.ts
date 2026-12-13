import {
    type MonitorMetric,
    type MonitorSample,
    type WorkloadActionInput,
    type WorkloadActions,
} from '@fullstack-starter/shared'

type Job = Omit<NonNullable<WorkloadActions['job']>, 'logs'> & { deadline: number }
export type WorkloadControl = { at: number; job?: Job }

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

export function workloadJobStatus(job: Job | undefined, now: number): Job | undefined {
    if (!job || job.deadline >= now) return job
    if (job.status === 'queued') return { ...job, status: 'expired' }
    if (job.status === 'sent') return { ...job, status: 'unknown' }
    return job
}

export function exchangeWorkloadAction(
    previous: WorkloadControl | undefined,
    report: MonitorSample['workloadControl'],
    metrics: MonitorMetric[],
    now: number,
) {
    let job = workloadJobStatus(previous?.job, now)
    let command
    let excerpt
    if (report?.result && job && report.result.id === job.id && (job.status === 'sent' || job.status === 'unknown')) {
        if (job.operation === 'logs' && report.result.status === 'done' && report.result.logs !== undefined) {
            excerpt = { id: job.id, logs: report.result.logs }
        }
        job = {
            ...job,
            status: report.result.status,
            deadline: now + 60_000,
        }
    } else if (job?.status === 'queued') {
        if (report && eligibleWorkload(metrics, job)) {
            command = { id: job.id, operation: job.operation, target: job.target }
            job = { ...job, status: 'sent', deadline: now + 50_000 }
        } else {
            job.status = 'unavailable'
        }
    }
    return { state: report || job ? { at: report ? now : 0, job } : undefined, command, excerpt }
}
