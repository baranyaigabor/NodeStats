import type { MonitorWorkload } from '@fullstack-starter/shared'
import { dockerService } from './docker-service'

export type WorkloadTarget = MonitorWorkload & { members?: MonitorWorkload[]; inferred?: boolean }
export type WorkloadBranch = {
    item: WorkloadTarget
    label?: string
    children?: WorkloadBranch[]
}

/**
 * Builds the summary row of a hierarchy level. A row the agent reported keeps its own readings and still gets the
 * members of the level, so that containers can be matched to it.
 * @param kind Engine of the level.
 * @param level Level of the row.
 * @param name Name of the row.
 * @param members Workloads that belong to the row.
 * @param reported Row as the agent reported it, when it did.
 */
function summary(
    kind: MonitorWorkload['kind'],
    level: NonNullable<MonitorWorkload['level']>,
    name: string,
    members: MonitorWorkload[],
    reported?: MonitorWorkload,
): WorkloadTarget {
    if (reported) return { ...reported, members }
    return {
        id: `summary:${level}:${name}`,
        kind,
        level,
        name,
        running: members.some(({ running }) => running),
        members,
    }
}

export function workloadHierarchy(items: readonly MonitorWorkload[]): WorkloadBranch[] {
    const docker = items.filter(({ kind }) => kind === 'docker')
    const kubernetes = items.filter(({ kind }) => kind === 'kubernetes')
    const vm = items.filter(({ kind }) => kind === 'vm')
    const result: WorkloadBranch[] = []
    if (docker.length) {
        const containers = docker.filter(({ level }) => !level)
        const projectRows = new Map<string, MonitorWorkload>()
        const services = new Map<
            string,
            {
                project?: string
                service?: string
                reported?: MonitorWorkload
                members: MonitorWorkload[]
                inferred: boolean
            }
        >()
        for (const item of docker) {
            if (item.level === 'Docker Compose project') {
                projectRows.set(item.composeProject ?? item.name, item)
            } else if (item.level === 'Docker service') {
                const service = dockerService(item)
                services.set(service?.label ?? item.name, { ...service, reported: item, members: [], inferred: false })
            }
        }
        const standalone: WorkloadBranch[] = []
        for (const item of containers) {
            const service = dockerService(item)
            if (!service) {
                standalone.push({ item })
                continue
            }
            const group = services.get(service.label) ?? { ...service, members: [] }
            group.members.push(item)
            services.set(service.label, group)
        }
        const projects = new Map<string, { children: WorkloadBranch[]; members: MonitorWorkload[] }>()
        const otherServices: WorkloadBranch[] = []
        for (const [label, { project, service, reported, members, inferred }] of [...services].sort(([a], [b]) =>
            a.localeCompare(b),
        )) {
            const branch: WorkloadBranch = {
                item: { ...summary('docker', 'Docker service', label, members, reported), inferred },
                label: service,
                children: members.map((item) => ({ item })),
            }
            if (!project) {
                otherServices.push(branch)
                continue
            }
            const group = projects.get(project) ?? { children: [], members: [] }
            group.children.push(branch)
            group.members.push(...members)
            projects.set(project, group)
        }
        for (const project of projectRows.keys()) {
            if (!projects.has(project)) projects.set(project, { children: [], members: [] })
        }
        const projectBranches: WorkloadBranch[] = [...projects]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([project, { children, members }]) => ({
                item: summary('docker', 'Docker Compose project', project, members, projectRows.get(project)),
                label: project,
                children,
            }))
        result.push({
            item: summary(
                'docker',
                'Docker runtime',
                'Docker',
                containers,
                docker.find(({ level }) => level === 'Docker runtime'),
            ),
            children: [...projectBranches, ...otherServices, ...standalone],
        })
    }
    if (kubernetes.length) {
        const pods = kubernetes.filter(({ level, deployment }) => !level && !deployment)
        const containerByPod = new Map<string, WorkloadBranch[]>()
        for (const item of kubernetes.filter(({ level }) => level === 'Kubernetes container')) {
            const split = item.name.lastIndexOf('/')
            const pod = item.name.slice(0, split)
            const containers = containerByPod.get(pod) ?? []
            containers.push({ item, label: item.name.slice(split + 1) })
            containerByPod.set(pod, containers)
        }
        const byNamespace = new Map<string, WorkloadBranch[]>()
        const namespaceRows = new Map<string, MonitorWorkload>()
        for (const item of kubernetes) {
            if (item.level === 'Kubernetes cluster' || item.level === 'Kubernetes container') continue
            if (item.level === 'Kubernetes namespace') {
                namespaceRows.set(item.name, item)
                if (!byNamespace.has(item.name)) byNamespace.set(item.name, [])
                continue
            }
            const split = item.name.indexOf('/')
            const namespace = split > 0 ? item.name.slice(0, split) : 'Unspecified namespace'
            const children = byNamespace.get(namespace) ?? []
            const label = item.name.slice(split + 1) + (item.level === 'Kubernetes service' ? ' (Service)' : '')
            children.push({ item, label, children: containerByPod.get(item.name) })
            byNamespace.set(namespace, children)
        }
        const children = [...byNamespace]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, children]) => ({
                item: summary(
                    'kubernetes',
                    'Kubernetes namespace',
                    name,
                    children.map(({ item }) => item).filter(({ level, deployment }) => !level && !deployment),
                    namespaceRows.get(name),
                ),
                children,
            }))
        result.push({
            item: summary(
                'kubernetes',
                'Kubernetes cluster',
                'Kubernetes',
                pods,
                kubernetes.find(({ level }) => level === 'Kubernetes cluster'),
            ),
            children,
        })
    }
    if (vm.length) {
        result.push({
            item: { id: 'vm', kind: 'vm', name: 'Virtual machines', running: true },
            children: vm.map((item) => ({ item })),
        })
    }
    return result
}

export function findWorkloadBranch(branches: WorkloadBranch[], id: string): WorkloadBranch | undefined {
    for (const branch of branches) {
        if (branch.item.id === id) return branch
        const found = branch.children && findWorkloadBranch(branch.children, id)
        if (found) return found
    }
}

export function findWorkload(branches: WorkloadBranch[], id: string): WorkloadTarget | undefined {
    return findWorkloadBranch(branches, id)?.item
}

export function collectWorkloadLeaves(branch: WorkloadBranch): { item: WorkloadTarget; label: string }[] {
    if (!branch.children?.length) {
        return [{ item: branch.item, label: branch.label ?? branch.item.name }]
    }
    const leaves: { item: WorkloadTarget; label: string }[] = []
    for (const child of branch.children) {
        if (!child.children?.length) {
            leaves.push({ item: child.item, label: child.item.name })
        } else {
            leaves.push(...collectWorkloadLeaves(child))
        }
    }
    return leaves
}

export function isWorkloadSummary(item: MonitorWorkload) {
    return item.deployment || Boolean(item.level && item.level !== 'Kubernetes container')
}

export function canManageWorkload(item: MonitorWorkload) {
    return item.kind !== 'vm' && (!item.level || item.deployment === true || item.control === true)
}
