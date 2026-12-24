import {
    CLEANUP_REGRET_COMPOSE_GRACE_MS,
    CLEANUP_REGRET_WINDOW_MS,
    CLEANUP_UNTICK_SUGGESTION_THRESHOLD,
    cleanupImageRef,
    cleanupIsProtected,
    cleanupRegretKey,
    type CleanupInventoryResource,
    type CleanupPinSuggestion,
    type CleanupProjectFacts,
    type CleanupProtectionKind,
    type CleanupProtectionRule,
    type CleanupRegretEntry,
    type CleanupRegretKind,
    type CleanupRepositoryFacts,
    type CleanupResourceKind,
    type WorkloadInventorySection,
} from '@fullstack-starter/shared'

/** Kind of an observation stored for last-seen-running history. */
export type CleanupObservationKind = 'image' | 'volume' | 'container'

/** One compact observation of an object seen running or in use. */
export type CleanupObservationRecord = {
    key: string
    kind: CleanupObservationKind
    displayName: string
    observedAt: Date
}

/** A removed item from a succeeded or partial execute cleanup job within the regret window. */
export type RecentCleanupRemoval = {
    jobId: string
    id: string
    kind: CleanupResourceKind
    name: string
    composeProject: string | null
    removedAt: Date
}

/** A detected regret waiting to be persisted for the node. */
export type DetectedCleanupRegret = {
    kind: CleanupRegretKind
    pattern: string
    displayName: string
    removedJobId: string
    composeProject: string | null
    lastRemovedAt: Date
    lastReappearedAt: Date
}

/** Stored user choice row tracking repeated unticks after "Select recommended". */
export type StoredCleanupChoice = {
    id: string
    kind: CleanupProtectionKind
    value: string
    label: string | null
    untickCount: number
    dismissed: boolean
    lastUntickedAt: Date
}

function clip(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function workloadImageRef(image: string, tag?: string): string | null {
    const trimmed = image.trim()
    if (!trimmed || trimmed === '<none>') return null
    const slash = trimmed.lastIndexOf('/')
    const colon = trimmed.lastIndexOf(':')
    if (colon > slash) return trimmed
    const resolvedTag = tag?.trim()
    if (!resolvedTag || resolvedTag === '<none>') return null
    return `${trimmed}:${resolvedTag}`
}

function parseMillis(value: string | undefined): number | null {
    if (!value) return null
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
}

/**
 * Extracts compact last-seen-running observations from the current `cleanupInventory` section and an optional
 * `workloadInventory` section. Only running or in-use objects are recorded.
 *
 * @param inventory Current cleanup inventory resources and repository summaries.
 * @param workloadInventory Optional current `workloadInventory` section.
 * @param observedAt Observation timestamp.
 */
export function extractRunningObservations(
    inventory: {
        resources: readonly CleanupInventoryResource[]
        projects?: readonly CleanupProjectFacts[]
        repositories?: readonly CleanupRepositoryFacts[]
    },
    workloadInventory: WorkloadInventorySection | undefined,
    observedAt: Date,
): CleanupObservationRecord[] {
    const records = new Map<string, CleanupObservationRecord>()
    const add = (key: string, kind: CleanupObservationKind, displayName: string) => {
        if (!key || key.length > 840) return
        if (!records.has(key)) {
            records.set(key, { key, kind, displayName: clip(displayName, 200), observedAt })
        }
    }

    for (const repo of inventory.repositories ?? []) {
        for (const tag of repo.runningTags) {
            if (!repo.name || !tag || repo.name === '<none>' || tag === '<none>') continue
            const ref = `${repo.name}:${tag}`
            add(`image:${ref}`, 'image', ref)
        }
    }

    for (const resource of inventory.resources) {
        const running = resource.inUse || (resource.facts?.usedByRunning ?? 0) > 0
        if (!running) continue
        if (resource.kind === 'image') {
            const ref = cleanupImageRef(resource)
            if (ref) add(`image:${ref}`, 'image', ref)
            add(`id:${resource.id}`, 'image', resource.name)
        } else if (resource.kind === 'volume') {
            add(`volume:${resource.name}`, 'volume', resource.name)
            add(`id:${resource.id}`, 'volume', resource.name)
        }
    }

    if (workloadInventory) {
        for (const container of workloadInventory.containers ?? []) {
            add(`container:${container.name}`, 'container', container.name)
            const ref = workloadImageRef(container.image, container.tag)
            if (ref) add(`image:${ref}`, 'image', ref)
        }
        for (const deployment of workloadInventory.deployments ?? []) {
            for (const container of deployment.containers) {
                const ref = workloadImageRef(container.image, container.tag)
                if (ref) add(`image:${ref}`, 'image', ref)
            }
        }
    }

    return [...records.values()]
}

/**
 * Compares newly arrived cleanup inventory resources against objects removed by succeeded or partial cleanup
 * jobs within the last 48 hours. Objects recreated by the same compose project within 5 minutes of the cleanup
 * completion are treated as normal compose restarts and do NOT count as regrets.
 *
 * @param removals Recent removed items from succeeded/partial execute jobs.
 * @param resources Current cleanup inventory resources.
 * @param observedAt Timestamp of the newly observed inventory.
 * @param previousResources Optional previous inventory resources used to recover `composeProject` for older jobs.
 */
export function detectCleanupRegrets(
    removals: readonly RecentCleanupRemoval[],
    resources: readonly CleanupInventoryResource[],
    observedAt: Date,
    previousResources: readonly CleanupInventoryResource[] = [],
): DetectedCleanupRegret[] {
    if (removals.length === 0 || resources.length === 0) return []
    const observedMs = observedAt.getTime()
    const previousById = new Map(previousResources.map((resource) => [resource.id, resource]))

    const removalsByKey = new Map<string, RecentCleanupRemoval[]>()
    for (const removal of removals) {
        const removedMs = removal.removedAt.getTime()
        if (observedMs < removedMs || observedMs - removedMs > CLEANUP_REGRET_WINDOW_MS) continue
        const key = cleanupRegretKey({
            kind: removal.kind,
            name: removal.name,
            facts: undefined,
        })
        if (!key) continue
        const mapKey = `${key.kind}:${key.pattern}`
        const list = removalsByKey.get(mapKey) ?? []
        list.push(removal)
        removalsByKey.set(mapKey, list)
    }

    if (removalsByKey.size === 0) return []

    const regrets = new Map<string, DetectedCleanupRegret>()
    for (const resource of resources) {
        const key = cleanupRegretKey(resource)
        if (!key) continue
        const mapKey = `${key.kind}:${key.pattern}`
        const candidates = removalsByKey.get(mapKey)
        if (!candidates || candidates.length === 0) continue

        // Pick the newest qualifying removal (one that is not excluded by the 5-minute compose restart window).
        let match: RecentCleanupRemoval | undefined
        for (const removal of candidates) {
            const removedMs = removal.removedAt.getTime()
            const removalCompose = removal.composeProject ?? previousById.get(removal.id)?.facts?.composeProject ?? null
            const currentCompose = resource.facts?.composeProject ?? null
            if (removalCompose && currentCompose && removalCompose === currentCompose) {
                const recreatedMs = parseMillis(resource.facts?.createdAt) ?? observedMs
                if (recreatedMs >= removedMs && recreatedMs - removedMs <= CLEANUP_REGRET_COMPOSE_GRACE_MS) {
                    continue
                }
            }
            if (!match || removal.removedAt.getTime() > match.removedAt.getTime()) {
                match = removal
            }
        }
        if (!match) continue

        const existing = regrets.get(mapKey)
        if (!existing || match.removedAt.getTime() > existing.lastRemovedAt.getTime()) {
            regrets.set(mapKey, {
                kind: key.kind,
                pattern: key.pattern,
                displayName: clip(resource.name, 200),
                removedJobId: match.jobId,
                composeProject: resource.facts?.composeProject ?? match.composeProject ?? null,
                lastRemovedAt: match.removedAt,
                lastReappearedAt: observedAt,
            })
        }
    }

    return [...regrets.values()]
}

/**
 * Filters stored choice rows down to active pin suggestions: unticked at least 3 times, not dismissed, and
 * not already protected by an explicit pin, pattern rule, or keep label.
 *
 * @param choices Stored choice rows for the account and node.
 * @param protections Active protection rules for the account and node.
 * @param resources Optional current inventory resources to exclude objects covered by a pattern or keep label.
 */
export function filterActiveSuggestions(
    choices: readonly StoredCleanupChoice[],
    protections: readonly CleanupProtectionRule[],
    resources: readonly CleanupInventoryResource[] = [],
): CleanupPinSuggestion[] {
    const byId = new Map(resources.map((resource) => [resource.id, resource]))
    const result: CleanupPinSuggestion[] = []
    for (const choice of choices) {
        if (choice.dismissed || choice.untickCount < CLEANUP_UNTICK_SUGGESTION_THRESHOLD) continue
        if (protections.some((rule) => rule.kind === choice.kind && rule.value === choice.value)) continue
        if (choice.kind === 'item') {
            const current = byId.get(choice.value)
            if (current && cleanupIsProtected(current, protections)) continue
        }
        result.push({
            id: choice.id,
            kind: choice.kind,
            value: choice.value,
            label: choice.label,
            untickCount: choice.untickCount,
            lastUntickedAt: choice.lastUntickedAt.toISOString(),
        })
    }
    return result
}

/** Converts persisted regret rows into the context shape consumed by `assessCleanupInventory`. */
export function toRegretEntries(
    rows: readonly {
        kind: CleanupRegretKind
        pattern: string
        displayName: string | null
        count: number
        lastReappearedAt: Date
    }[],
): CleanupRegretEntry[] {
    return rows.map((row) => ({
        kind: row.kind,
        pattern: row.pattern,
        displayName: row.displayName,
        count: row.count,
        reappearedAt: row.lastReappearedAt.getTime(),
    }))
}
