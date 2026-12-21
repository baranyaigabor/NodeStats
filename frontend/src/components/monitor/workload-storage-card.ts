/**
 * Wording of the Storage card of a workload page. The number of a Docker container is the size of its writable
 * layer only, so the card says so. Everything here is pure.
 * @module
 */
import type { WorkloadTarget } from './workload-hierarchy'

/** What the Storage card says about its number. */
export interface StorageCardDetails {
    /** Whether the card can show the capacity of the storage beside the usage. */
    readonly capacity: boolean
    readonly description: string
    /** Title of the card. */
    readonly label: string
}

/** Title of the card when the number is the usage of the workload as a whole. */
export const STORAGE_LABEL = 'Storage'
/** Title of the card of a Docker container, whose number is the writable layer and nothing else. */
export const WRITABLE_LAYER_LABEL = 'Storage (writable layer)'

function storageBasis(item: WorkloadTarget): Omit<StorageCardDetails, 'label'> {
    switch (item.level) {
        case 'Docker runtime':
            return { capacity: true, description: 'Docker backing storage. Shared volumes may contain other files.' }
        case 'Kubernetes cluster':
            return { capacity: true, description: 'Pod ephemeral usage and allocatable storage on the node.' }
        case 'Docker Compose project':
        case 'Docker service':
            return {
                capacity: false,
                description: 'Total container writable layers, excluding images, logs and volumes.',
            }
        case 'Kubernetes namespace':
        case 'Kubernetes service':
            return { capacity: false, description: 'Ephemeral storage used by the pods in this view.' }
        case 'Kubernetes container':
            return { capacity: false, description: 'Container writable layer and logs.' }
    }
    if (item.deployment) return { capacity: false, description: 'Ephemeral storage used by deployment pods.' }
    if (!item.level) {
        if (item.kind === 'docker')
            return { capacity: false, description: 'Container writable layer, excluding images, logs and volumes.' }
        if (item.kind === 'kubernetes')
            return {
                capacity: false,
                description: 'Pod ephemeral storage, including logs and local ephemeral volumes.',
            }
    }
    return { capacity: false, description: 'Storage usage reported by the collector for this workload.' }
}

/**
 * Words the Storage card of a workload.
 * @param item The workload of the page.
 */
export function storageDetails(item: WorkloadTarget): StorageCardDetails {
    const isDockerContainer = item.kind === 'docker' && !item.level
    return { ...storageBasis(item), label: isDockerContainer ? WRITABLE_LAYER_LABEL : STORAGE_LABEL }
}
