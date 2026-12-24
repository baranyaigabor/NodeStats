import {
    cleanupImageRepository,
    matchCleanupProtections,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupResourceView,
} from '@fullstack-starter/shared'

/** One option presented when the user clicks "Keep" on an inventory row. */
export type ProtectionChoice = {
    input: CleanupProtectionInput
    label: string
    recommended: boolean
}

/**
 * Returns the protection options offered when the user clicks "Keep" on a row.
 * Images offer pinning every image of the repository (recommended, because image ids change on rebuild) or just
 * this image. Compose volumes offer pinning every volume of the project or just this volume.
 * @param resource The inventory row.
 */
export function protectionChoicesFor(resource: CleanupResourceView): ProtectionChoice[] {
    const repository = cleanupImageRepository(resource)
    if (repository !== null) {
        return [
            {
                input: { kind: 'imageRepository', value: repository, label: repository },
                label: `Every image of ${repository}`,
                recommended: true,
            },
            {
                input: { kind: 'item', value: resource.id, label: resource.name },
                label: 'This image',
                recommended: false,
            },
        ]
    }
    const composeProject = resource.kind === 'volume' ? resource.facts?.composeProject : undefined
    if (composeProject) {
        return [
            {
                input: { kind: 'composeProjectVolume', value: composeProject, label: composeProject },
                label: `Every volume of project ${composeProject}`,
                recommended: true,
            },
            {
                input: { kind: 'item', value: resource.id, label: resource.name },
                label: 'This volume',
                recommended: false,
            },
        ]
    }
    return [
        {
            input: { kind: 'item', value: resource.id, label: resource.name },
            label: 'Pin this object',
            recommended: false,
        },
    ]
}

/** Returns the exact `item` protection matching this row, if one exists. */
export function exactPinFor(
    resource: Pick<CleanupResourceView, 'id'>,
    protections: readonly CleanupProtection[],
): CleanupProtection | undefined {
    return protections.find((entry) => entry.kind === 'item' && entry.value === resource.id)
}

/** Returns the pattern protection matching this row, if one exists. */
export function matchingPatternFor(
    resource: Pick<CleanupResourceView, 'id' | 'kind' | 'name' | 'facts'>,
    protections: readonly CleanupProtection[],
): CleanupProtection | undefined {
    const match = matchCleanupProtections(resource, protections).find((entry) => entry.source === 'pattern')
    if (!match?.protectionId) return undefined
    return protections.find((entry) => entry.id === match.protectionId)
}

/** Returns only pattern protections (`imageRepository` and `composeProjectVolume`) for quick management. */
export function patternProtections(protections: readonly CleanupProtection[]): CleanupProtection[] {
    return protections.filter((entry) => entry.kind !== 'item')
}

/** Human-readable description of a stored protection rule. */
export function protectionRuleLabel(protection: Pick<CleanupProtection, 'kind' | 'value' | 'label'>): string {
    switch (protection.kind) {
        case 'imageRepository':
            return `Every image of ${protection.value}`
        case 'composeProjectVolume':
            return `Every volume of project ${protection.value}`
        case 'item':
            return protection.label ?? protection.value
    }
}
