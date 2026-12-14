/**
 * Tolerant readers of the sections behind the workload deep panel: `workloadDeep` (container exits, waiting reasons
 * and volume claim usage), `imageFreshness` (opt-in registry check) and `workloadInventory` (which image a workload
 * runs). The entry schemas are the ones of the shared contract (`docs/spec/sections/workloads.md`). Every list entry is
 * read on its own, so one malformed entry is counted and left out instead of hiding the rest of the report, and a
 * vocabulary this client does not know reads as `unknown`, never as a known good value.
 * @module
 */
import { z } from 'zod'
import {
    ClaimStateSchema,
    ContainerStateSchema,
    IMAGE_FRESHNESS_MAX_IMAGES,
    ImageFreshnessImageSchema,
    WORKLOAD_DEEP_MAX_CLAIMS,
    WORKLOAD_DEEP_MAX_CONTAINERS,
    WorkloadEnginesSchema,
    WorkloadInventorySectionSchema,
    type ClaimState,
    type ContainerState,
    type ImageFreshnessImage,
    type WorkloadAccess,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { lenient, parseEntries } from '../insights/tolerant'

/** What the agent could read from one engine. A value this client does not know reads as `unknown`. */
export type EngineAccess = WorkloadAccess

const DeepWireSchema = z.object({
    engines: lenient(WorkloadEnginesSchema),
    complete: lenient(z.boolean()),
    containers: lenient(z.array(z.unknown()).max(WORKLOAD_DEEP_MAX_CONTAINERS)),
    claims: lenient(z.array(z.unknown()).max(WORKLOAD_DEEP_MAX_CLAIMS)),
})

/** One container with the exit of its last run kept apart from its current waiting reason. */
export type DeepContainer = ContainerState

/** One persistent volume claim. The sizes describe the claim, only `usage` describes use. */
export type DeepClaim = ClaimState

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
    const containers = parseEntries(ContainerStateSchema, wire.containers)
    const claims = parseEntries(ClaimStateSchema, wire.claims)
    return {
        engines: wire.engines ?? {},
        complete: wire.complete,
        containers: containers.entries,
        claims: claims.entries,
        skipped: containers.skipped + claims.skipped,
    }
}

const FreshnessWireSchema = z.object({
    enabled: lenient(z.boolean()),
    intervalSeconds: lenient(z.number().int().min(1)),
    complete: lenient(z.boolean()),
    images: lenient(z.array(z.unknown()).max(IMAGE_FRESHNESS_MAX_IMAGES)),
})

/** The result of the registry check for one image reference. */
export type FreshnessImage = ImageFreshnessImage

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
    const images = parseEntries(ImageFreshnessImageSchema, wire.images)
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
