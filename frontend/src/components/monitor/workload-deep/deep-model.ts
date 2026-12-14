/**
 * View model of the workload deep panel: which containers, claims and images belong to the selected workload, how a
 * container ended and how it is doing now (an out of memory kill and a crash loop are different things and are kept
 * apart), which containers were recreated, how full a volume claim is when it was measured, and how fresh an image
 * is against its registry. Everything here is pure.
 * @module
 */
import { timestampMs } from '../insights/insight-format'
import type { WorkloadTarget } from '../workload-hierarchy'
import type { DeepClaim, DeepContainer, FreshnessImage, ImageFreshnessReading, WorkloadImageRef } from './deep-sections'

/** Usage at or above which a claim is a warning and a problem. */
export const CLAIM_WARN_PERCENT = 80
export const CLAIM_DANGER_PERCENT = 90

/** Weight of a verdict. */
export type DeepTone = 'ok' | 'warn' | 'danger' | 'muted'

/** What happened to a container, in one word. */
export type ContainerVerdict =
    | 'healthy'
    | 'oom-killed'
    | 'crash-loop'
    | 'image-pull'
    | 'waiting'
    | 'restarted'
    | 'failed'
    | 'completed'
    | 'unknown'

/** Wording of a verdict. */
export interface VerdictView {
    readonly label: string
    readonly tone: DeepTone
    readonly detail: string
}

/** Wording of every verdict. */
export const VERDICT_VIEWS: Readonly<Record<ContainerVerdict, VerdictView>> = {
    healthy: {
        label: 'Healthy',
        tone: 'ok',
        detail: 'Running, and the last run did not end in a failure that is still visible.',
    },
    'oom-killed': {
        label: 'Out of memory',
        tone: 'danger',
        detail: 'The last run was killed because it used more memory than its limit allows.',
    },
    'crash-loop': {
        label: 'Crash loop',
        tone: 'danger',
        detail: 'Kubernetes keeps restarting the container after it failed, and waits longer each time.',
    },
    'image-pull': {
        label: 'Image not pulled',
        tone: 'danger',
        detail: 'The image cannot be pulled, so the container never started.',
    },
    waiting: { label: 'Waiting', tone: 'warn', detail: 'The container is waiting to start.' },
    restarted: {
        label: 'Restarted',
        tone: 'warn',
        detail: 'Running again after a run that ended. The exit of that run is shown beside it.',
    },
    failed: { label: 'Exited with error', tone: 'danger', detail: 'The container stopped with a non-zero exit code.' },
    completed: { label: 'Completed', tone: 'muted', detail: 'The container finished with exit code 0.' },
    unknown: { label: 'Unknown', tone: 'muted', detail: 'The agent could not tell the state of this container.' },
}

const NAMESPACE_LEVEL = 'Kubernetes namespace'
const CRASH_LOOP_REASON = 'CrashLoopBackOff'
const IMAGE_PULL_REASONS: ReadonlySet<string> = new Set(['ImagePullBackOff', 'ErrImagePull', 'InvalidImageName'])
const RUNNING_STATES: ReadonlySet<string> = new Set(['running'])
const FINISHED_STATES: ReadonlySet<string> = new Set(['exited', 'terminated', 'dead'])

function failedExit(container: DeepContainer): boolean {
    return container.lastExit !== undefined && container.lastExit.code !== 0
}

function isRunning(container: DeepContainer): boolean {
    return container.state !== undefined && RUNNING_STATES.has(container.state)
}

function isFinished(container: DeepContainer): boolean {
    return container.state !== undefined && FINISHED_STATES.has(container.state)
}

/**
 * Judges a container. An out of memory kill is recognized from the flag of the last exit, a crash loop from the
 * current waiting reason. The flag wins while the container is not running, because it names the cause, and the
 * waiting reason stays visible in its own column.
 * @param container The container.
 */
export function judgeContainer(container: DeepContainer): ContainerVerdict {
    const reason = container.waiting?.reason
    if (isRunning(container)) {
        return failedExit(container) || container.lastExit?.oomKilled === true || (container.restartCount ?? 0) > 0
            ? 'restarted'
            : 'healthy'
    }
    if (container.lastExit?.oomKilled === true) return 'oom-killed'
    if (reason === CRASH_LOOP_REASON) return 'crash-loop'
    if (reason !== undefined && IMAGE_PULL_REASONS.has(reason)) return 'image-pull'
    if (container.waiting !== undefined || container.state === 'waiting') return 'waiting'
    if (isFinished(container)) return container.lastExit?.code === 0 ? 'completed' : 'failed'
    return 'unknown'
}

/**
 * Describes how the last run ended.
 * @param container The container.
 * @returns The wording, or `undefined` when the container has no finished run on record.
 */
export function describeLastExit(container: DeepContainer): { text: string; tone: DeepTone } | undefined {
    const exit = container.lastExit
    if (exit === undefined) return undefined
    const parts = [`exit ${exit.code}`, exit.reason]
    if (exit.signal !== undefined) parts.push(`signal ${exit.signal}`)
    if (exit.oomKilled === true) parts.unshift('out of memory')
    const tone: DeepTone = exit.oomKilled === true || exit.code !== 0 ? 'danger' : 'muted'
    return { text: parts.filter(Boolean).join(' · '), tone }
}

/**
 * Describes the current state of a container: the waiting reason when there is one, else the run state.
 * @param container The container.
 */
export function describeCurrent(container: DeepContainer): { text: string; tone: DeepTone } {
    const reason = container.waiting?.reason
    if (reason !== undefined) {
        const tone: DeepTone = reason === CRASH_LOOP_REASON || IMAGE_PULL_REASONS.has(reason) ? 'danger' : 'warn'
        return { text: reason, tone }
    }
    if (isRunning(container)) return { text: 'Running', tone: 'ok' }
    return { text: container.state ?? 'Unknown', tone: 'muted' }
}

function memberNames(workload: WorkloadTarget): string[] {
    const members = (workload.members ?? []).flatMap((member) => memberNames(member))
    return [workload.name, ...members]
}

function podOf(container: DeepContainer): string | undefined {
    return container.name?.includes('/') ? container.name.split('/')[0] : undefined
}

/**
 * Picks the containers that belong to the selected workload: by name, by the pod a container runs in, and through
 * the members of a group such as a deployment or a namespace.
 * @param workload The selected workload.
 * @param containers Containers of the node.
 */
export function containersOf(workload: WorkloadTarget, containers: readonly DeepContainer[]): DeepContainer[] {
    const names = new Set(memberNames(workload))
    const namespaces = workload.level === NAMESPACE_LEVEL ? names : new Set<string>()
    return containers.filter(
        (container) =>
            (container.name !== undefined && names.has(container.name)) ||
            names.has(podOf(container) ?? '') ||
            (container.namespace !== undefined && namespaces.has(container.namespace)),
    )
}

/**
 * Picks the volume claims of the namespaces the workload's containers run in, or the claim the workload is named after.
 * A claim does not say which pod mounts it, so the namespace is the honest scope.
 * @param workload The selected workload.
 * @param matched Containers of the workload.
 * @param claims Claims of the node.
 */
export function claimsOf(
    workload: WorkloadTarget,
    matched: readonly DeepContainer[],
    claims: readonly DeepClaim[],
): DeepClaim[] {
    const namespaces = new Set(matched.flatMap((container) => container.namespace ?? []))
    if (workload.level === NAMESPACE_LEVEL) namespaces.add(workload.name)
    return claims.filter(
        (claim) => claim.name === workload.name || (claim.namespace !== undefined && namespaces.has(claim.namespace)),
    )
}

/** What the view remembers to tell a recreated container: the instance of every container in the last report. */
export interface RecreatedState {
    /** Fingerprint of the last report, to skip a render that carries the same one. */
    readonly signature: string
    readonly instances: ReadonlyMap<string, string>
    /** Ids that got a new instance since the view opened. */
    readonly recreated: ReadonlySet<string>
}

/**
 * Folds a new report into the memory of recreated containers. A new instance under the same stable id is a recreated
 * container, and it stays marked until the view closes.
 * @param previous Memory after the previous report.
 * @param containers Containers of the current report.
 * @param signature Fingerprint of the current report.
 */
export function detectRecreated(
    previous: RecreatedState,
    containers: readonly DeepContainer[],
    signature: string,
): RecreatedState {
    const instances = new Map<string, string>()
    const recreated = new Set(previous.recreated)
    for (const { id, instance } of containers) {
        if (instance === undefined) continue
        instances.set(id, instance)
        const before = previous.instances.get(id)
        if (before !== undefined && before !== instance) recreated.add(id)
    }
    return { signature, instances, recreated }
}

/**
 * Orders the records of one container id into generations, oldest first, by start time.
 * @param containers Records of a report.
 * @returns For every id with more than one instance, its records oldest first.
 */
export function generationsOf(containers: readonly DeepContainer[]): Map<string, DeepContainer[]> {
    const byId = new Map<string, DeepContainer[]>()
    for (const container of containers) byId.set(container.id, [...(byId.get(container.id) ?? []), container])
    const several = new Map<string, DeepContainer[]>()
    for (const [id, records] of byId) {
        if (records.length > 1) {
            several.set(
                id,
                [...records].sort(
                    (left, right) => (timestampMs(left.startedAt) ?? 0) - (timestampMs(right.startedAt) ?? 0),
                ),
            )
        }
    }
    return several
}

/** Position of a record among the generations of its container id. */
export interface GenerationPosition {
    readonly index: number
    readonly total: number
}

/**
 * Finds the generation of a container record.
 * @param generations Result of `generationsOf`.
 * @param container The record.
 * @returns The one based position, or `undefined` when the id has a single instance.
 */
export function generationOf(
    generations: ReadonlyMap<string, readonly DeepContainer[]>,
    container: DeepContainer,
): GenerationPosition | undefined {
    const records = generations.get(container.id)
    if (records === undefined) return undefined
    return { index: records.indexOf(container) + 1, total: records.length }
}

/** How a claim is shown. */
export interface ClaimView {
    readonly label: string
    readonly tone: DeepTone
    readonly detail: string
    /** Percentage of the capacity, present only for measured usage. */
    readonly percent?: number
}

/**
 * Judges a claim. A percentage exists only for usage that was measured on the volume. A claim size alone, however
 * large, never produces one, and a claim that is not mounted says so.
 * @param claim The claim.
 */
export function judgeClaim(claim: DeepClaim): ClaimView {
    const usage = claim.usage
    if (claim.mounted === false || usage?.state === 'notMounted') {
        return {
            label: 'Not mounted',
            tone: 'muted',
            detail: 'No pod mounts this claim, so there are no volume statistics.',
        }
    }
    if (usage?.state === 'measured' && usage.percent !== undefined) {
        const tone =
            usage.percent >= CLAIM_DANGER_PERCENT ? 'danger' : usage.percent >= CLAIM_WARN_PERCENT ? 'warn' : 'ok'
        return {
            label: `${Math.round(usage.percent)} % used`,
            tone,
            detail: 'Measured on the mounted volume.',
            percent: usage.percent,
        }
    }
    if (usage?.state === 'unavailable') {
        return {
            label: 'Usage not available',
            tone: 'muted',
            detail: 'The volume statistics source could not be read.',
        }
    }
    return {
        label: 'Usage unknown',
        tone: 'muted',
        detail: 'Nothing was measured. The requested size is not a usage and is not turned into a percentage.',
    }
}

/** How an image compares with its registry. */
export interface FreshnessView {
    readonly label: string
    readonly tone: DeepTone
    readonly detail: string
}

const FRESHNESS_REASONS: Readonly<Record<string, string>> = {
    registryUnreachable: 'The registry could not be reached.',
    authRequired: 'The registry asks for credentials, which the check never sends.',
    notFound: 'The registry does not know this tag.',
    rateLimited: 'The registry limited the rate of the check.',
    unsupportedRegistry: 'This registry is not supported by the check.',
    unexpectedResponse: 'The registry answered in a way the check does not understand.',
    noRunningDigest: 'The digest of the running image is not known.',
    notChecked: 'The image has not been checked yet.',
}

/**
 * Judges the freshness of an image. An image whose registry digest could not be determined is unknown and never
 * current.
 * @param image The result for one image.
 */
export function judgeFreshness(image: FreshnessImage): FreshnessView {
    switch (image.state) {
        case 'current':
            return {
                label: 'Up to date',
                tone: 'ok',
                detail: 'The running digest equals the registry digest of the tag.',
            }
        case 'outdated':
            return {
                label: 'Newer image available',
                tone: 'warn',
                detail: 'The registry has a different digest for this tag than the one that runs.',
            }
        default:
            return {
                label: 'Unknown',
                tone: 'muted',
                detail: image.reason
                    ? (FRESHNESS_REASONS[image.reason] ?? `Reason: ${image.reason}.`)
                    : 'The agent could not tell.',
            }
    }
}

const DOCKER_HUB = 'docker.io'
const DOCKER_HUB_ALIASES: ReadonlySet<string> = new Set([DOCKER_HUB, 'index.docker.io', 'registry-1.docker.io'])
const OFFICIAL_NAMESPACE = 'library'
const DEFAULT_TAG = 'latest'

function namesRegistry(segment: string): boolean {
    return segment.includes('.') || segment.includes(':') || segment === 'localhost'
}

/**
 * Spells an image the way the agent spells the reference of a registry check: `registry/repository:tag`, with Docker
 * Hub as `docker.io`, its official images under `library` and `latest` for a missing tag.
 * @param image Image name as the inventory writes it.
 * @param tag Tag, when the inventory names one.
 */
export function canonicalReference(image: string, tag: string | undefined): string {
    const [first, ...rest] = image.split('/')
    const hasRegistry = rest.length > 0 && namesRegistry(first)
    const registry = hasRegistry ? (DOCKER_HUB_ALIASES.has(first) ? DOCKER_HUB : first) : DOCKER_HUB
    const path = hasRegistry ? rest : [first, ...rest]
    const repository = registry === DOCKER_HUB && path.length === 1 ? [OFFICIAL_NAMESPACE, ...path] : path
    return `${registry}/${repository.join('/')}:${tag || DEFAULT_TAG}`
}

/**
 * Whether a deployment of the workload inventory runs in the workload: by the name of the workload or of one of its
 * members, or, for a pod, because Kubernetes names the pods of a deployment after it with a generated suffix.
 */
function runsInWorkload(
    ref: WorkloadImageRef,
    names: ReadonlySet<string>,
    containers: readonly DeepContainer[],
): boolean {
    if (names.has(ref.workload)) return true
    if (ref.namespace === undefined) return false
    return containers.some(
        (container) =>
            container.namespace === ref.namespace && podOf(container)?.startsWith(`${ref.workload}-`) === true,
    )
}

/**
 * Picks the images the workload inventory names for the selected workload.
 * @param workload The selected workload.
 * @param containers Containers of the workload.
 * @param refs Images the workload inventory names.
 */
export function imageRefsOf(
    workload: WorkloadTarget,
    containers: readonly DeepContainer[],
    refs: readonly WorkloadImageRef[],
): WorkloadImageRef[] {
    const names = new Set(memberNames(workload))
    return refs.filter((ref) => runsInWorkload(ref, names, containers))
}

/**
 * Picks the freshness results of the given images.
 * @param refs Images of the workload.
 * @param reading The `imageFreshness` reading.
 */
export function freshnessOf(refs: readonly WorkloadImageRef[], reading: ImageFreshnessReading): FreshnessImage[] {
    const wanted = new Set(refs.map((ref) => canonicalReference(ref.image, ref.tag)))
    return reading.images.filter((image) => wanted.has(image.reference))
}
