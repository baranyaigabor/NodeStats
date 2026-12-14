/**
 * Tolerant readers of the sections behind the workload deep panel: `workloadDeep` (container exits, waiting reasons
 * and volume claim usage), `imageFreshness` (opt-in registry check) and `workloadInventory` (which image a workload
 * runs). The wire contract is documented in `docs/spec/sections/workloads.md`. The typed schemas of the agent are not
 * on the integration branch yet, so the shapes are read here with the same field names and the same open
 * vocabulary: a value this client does not know is kept as text or read as unknown, never as a known good one.
 * @module
 */
import { z } from 'zod'
import { WorkloadInventorySectionSchema } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { lenient, parseEntries } from '../insights/tolerant'

/** Most containers and claims a `workloadDeep` report carries. */
export const MAX_DEEP_CONTAINERS = 200
export const MAX_DEEP_CLAIMS = 60

/** Most images an `imageFreshness` report carries. */
export const MAX_FRESHNESS_IMAGES = 100

const MAX_TEXT = 512
const text = z.string().max(MAX_TEXT)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const timestamp = z.iso.datetime({ offset: true })

/** What the agent could read from one engine. A value this client does not know reads as `unknown`. */
export const ACCESS_STATES = ['available', 'unavailable', 'denied', 'unsupported', 'unknown'] as const
const AccessSchema = z.enum(ACCESS_STATES).catch('unknown')

/** Access state of an engine. */
export type EngineAccess = z.infer<typeof AccessSchema>

const EnginesSchema = z.object({ docker: lenient(AccessSchema), kubernetes: lenient(AccessSchema) })

const WaitingSchema = z.object({ reason: text, message: lenient(text) })

const ExitSchema = z.object({
    code: z.number().int(),
    reason: text,
    oomKilled: lenient(z.boolean()),
    signal: lenient(z.number().int()),
    message: lenient(text),
    finishedAt: lenient(timestamp),
})

const ContainerSchema = z.object({
    id: z.string().min(1).max(MAX_TEXT),
    engine: lenient(z.string().max(32)),
    namespace: lenient(text),
    name: lenient(text),
    instance: lenient(text),
    state: lenient(z.string().max(32)),
    restartCount: lenient(count),
    startedAt: lenient(timestamp),
    waiting: lenient(WaitingSchema),
    lastExit: lenient(ExitSchema),
})

const UsageSchema = z.object({
    state: z.string().max(32).catch('unknown'),
    usedBytes: lenient(count),
    capacityBytes: lenient(count),
    availableBytes: lenient(count),
    percent: lenient(z.number().min(0).max(100)),
})

const ClaimSchema = z.object({
    id: z.string().min(1).max(MAX_TEXT),
    namespace: lenient(text),
    name: lenient(text),
    phase: lenient(text),
    mounted: lenient(z.boolean()),
    storageClass: lenient(text),
    requestedBytes: lenient(count),
    provisionedBytes: lenient(count),
    usage: lenient(UsageSchema),
})

const DeepWireSchema = z.object({
    engines: lenient(EnginesSchema),
    complete: lenient(z.boolean()),
    containers: lenient(z.array(z.unknown()).max(MAX_DEEP_CONTAINERS)),
    claims: lenient(z.array(z.unknown()).max(MAX_DEEP_CLAIMS)),
})

/** One container with the exit of its last run kept apart from its current waiting reason. */
export type DeepContainer = z.infer<typeof ContainerSchema>

/** One persistent volume claim. The sizes describe the claim, only `usage` describes use. */
export type DeepClaim = z.infer<typeof ClaimSchema>

/** What the `workloadDeep` section says. */
export interface WorkloadDeepReading {
    readonly engines: { readonly docker?: EngineAccess; readonly kubernetes?: EngineAccess }
    /** `false` when an engine could not be read or a list was cut, so a missing object proves nothing. */
    readonly complete: boolean | undefined
    readonly containers: readonly DeepContainer[]
    readonly claims: readonly DeepClaim[]
    readonly skipped: number
}

/**
 * Reads the `workloadDeep` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readWorkloadDeep(section: NodeSection | undefined): WorkloadDeepReading | undefined {
    const wire = parseSectionPayload(section, DeepWireSchema)
    if (wire === undefined) return undefined
    const containers = parseEntries(ContainerSchema, wire.containers)
    const claims = parseEntries(ClaimSchema, wire.claims)
    return {
        engines: wire.engines ?? {},
        complete: wire.complete,
        containers: containers.entries,
        claims: claims.entries,
        skipped: containers.skipped + claims.skipped,
    }
}

const FreshnessImageSchema = z.object({
    reference: text,
    state: z.string().max(16).catch('unknown'),
    reason: lenient(z.string().max(32)),
    runningDigests: lenient(z.array(text).max(32)),
    registryDigest: lenient(text),
    checkedAt: lenient(timestamp),
    workloads: lenient(count),
})

const FreshnessWireSchema = z.object({
    enabled: lenient(z.boolean()),
    intervalSeconds: lenient(z.number().int().min(1)),
    complete: lenient(z.boolean()),
    images: lenient(z.array(z.unknown()).max(MAX_FRESHNESS_IMAGES)),
})

/** The result of the registry check for one image reference. */
export type FreshnessImage = z.infer<typeof FreshnessImageSchema>

/** What the `imageFreshness` section says. */
export interface ImageFreshnessReading {
    /** `false` while the opt-in registry check is off. No registry was asked then. */
    readonly enabled: boolean | undefined
    readonly intervalSeconds?: number
    readonly images: readonly FreshnessImage[]
    readonly skipped: number
}

/**
 * Reads the `imageFreshness` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readImageFreshness(section: NodeSection | undefined): ImageFreshnessReading | undefined {
    const wire = parseSectionPayload(section, FreshnessWireSchema)
    if (wire === undefined) return undefined
    const images = parseEntries(FreshnessImageSchema, wire.images)
    return {
        enabled: wire.enabled,
        intervalSeconds: wire.intervalSeconds,
        images: images.entries,
        skipped: images.skipped,
    }
}

/** One image a workload runs, as the workload inventory names it. */
export interface WorkloadImageRef {
    /** Container or deployment name the image belongs to. */
    readonly workload: string
    readonly namespace?: string
    readonly image: string
    readonly tag?: string
}

/**
 * Lists the images the workload inventory names. A deployment contributes its containers, a Docker container its image.
 * @param section The `workloadInventory` section of the node, or `undefined` while it loads.
 * @returns The images, or `undefined` when the section carries no data.
 */
export function readWorkloadImages(section: NodeSection | undefined): WorkloadImageRef[] | undefined {
    const inventory = parseSectionPayload(section, WorkloadInventorySectionSchema)
    if (inventory === undefined) return undefined
    const deployments = (inventory.deployments ?? []).flatMap((deployment) =>
        deployment.containers.map((container) => ({
            workload: deployment.name,
            namespace: deployment.namespace,
            image: container.image,
            tag: container.tag,
        })),
    )
    const containers = (inventory.containers ?? []).map((container) => ({
        workload: container.name,
        image: container.image,
        tag: container.tag,
    }))
    return [...deployments, ...containers]
}
