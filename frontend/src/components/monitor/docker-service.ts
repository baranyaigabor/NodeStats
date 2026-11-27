import type { MonitorWorkload } from '@fullstack-starter/shared'

type DockerService = {
    label: string
    project?: string
    service?: string
    inferred: boolean
}

function composeService(project: string, service: string, inferred = false): DockerService {
    return { label: project + ' / ' + service, project, service, inferred }
}

export function dockerService(item: MonitorWorkload): DockerService | undefined {
    if (item.kind !== 'docker') return undefined
    if (item.composeService) {
        return item.composeProject
            ? composeService(item.composeProject, item.composeService)
            : { label: item.composeService, inferred: false }
    }
    if (item.level === 'Docker service') {
        const separator = item.name.indexOf(' / ')
        if (separator > 0 && separator + 3 < item.name.length)
            return composeService(item.name.slice(0, separator), item.name.slice(separator + 3))
    }
    const replica = /^(.*?)([-_])[1-9]\d*$/.exec(item.name)
    if (!replica) return undefined
    const [, stem, separator] = replica
    if (item.composeProject) {
        const prefix = item.composeProject + separator
        if (!stem.startsWith(prefix) || stem.length === prefix.length) return undefined
        return composeService(item.composeProject, stem.slice(prefix.length), true)
    }
    // Legacy data has no labels. Keep the whole prefix because either the
    // project or service name can contain the Compose separator.
    return stem.includes(separator) ? { label: stem, inferred: true } : undefined
}
