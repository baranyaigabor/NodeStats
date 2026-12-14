import type { MonitorTier } from '@fullstack-starter/shared'
import { HOUR_BUCKET_MS, MINUTE_BUCKET_MS } from '../rollup/bucket-stats.js'
import type { RetentionPolicy } from '../rollup/retention-policy.js'

/** Finest-to-coarsest list of output resolutions in seconds that automatic selection chooses from. */
export const HISTORY_RESOLUTION_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 14_400] as const

/** Most points that automatic resolution selection aims for in one series. */
export const HISTORY_TARGET_POINTS = 1500

/** Sampling interval assumed for a node that has no configured refresh interval. */
export const DEFAULT_CADENCE_SECONDS = 2

/** Workload metrics are recorded at most once per this many seconds. */
export const WORKLOAD_CADENCE_SECONDS = 10

const MINUTE_SECONDS = MINUTE_BUCKET_MS / 1000
const HOUR_SECONDS = HOUR_BUCKET_MS / 1000

const PRESET_RESOLUTION_SECONDS: Record<number, number> = {
    900: 1,
    3600: 10,
    86_400: 120,
    604_800: 600,
    2_592_000: 1800,
    5_184_000: 3600,
    7_776_000: 7200,
}

/** Inputs that decide which tier serves a request and at which resolution. */
export interface HistoryPlanInput {
    startMs: number
    endMs: number
    nowMs: number
    relativeSeconds: number | null
    cadenceSeconds: number
    policy: RetentionPolicy
}

/** The tier that limits a request and the resolution of the response. */
export interface HistoryPlan {
    tier: MonitorTier
    resolutionSeconds: number
}

/**
 * Smallest honest spacing between points of a node: its own refresh interval, never finer than one second.
 * Workload metrics are written at most every {@link WORKLOAD_CADENCE_SECONDS} seconds.
 */
export function sourceCadenceSeconds(refreshIntervalMs: number | null, workloadOnly: boolean): number {
    const node = refreshIntervalMs === null ? DEFAULT_CADENCE_SECONDS : Math.max(1, Math.ceil(refreshIntervalMs / 1000))
    return workloadOnly ? Math.max(node, WORKLOAD_CADENCE_SECONDS) : node
}

/**
 * Coarsest tier that holds data for the start of the window. Older data lives in coarser tiers, so the
 * response cannot be finer than the tier that serves its oldest point.
 */
export function limitingTier(startMs: number, nowMs: number, policy: RetentionPolicy): MonitorTier {
    if (startMs < nowMs - policy.minuteMs) return 'hour'
    if (startMs < nowMs - policy.rawMs) return 'minute'
    return 'raw'
}

/** Finest resolution a tier can deliver for a node with the given sampling interval. */
export function tierResolutionFloor(tier: MonitorTier, cadenceSeconds: number): number {
    switch (tier) {
        case 'raw':
            return cadenceSeconds
        case 'minute':
            return Math.max(MINUTE_SECONDS, cadenceSeconds)
        case 'hour':
            return HOUR_SECONDS
        default: {
            const unreachable: never = tier
            throw new Error('Unknown tier ' + String(unreachable))
        }
    }
}

function automaticResolution(windowSeconds: number, floorSeconds: number): number {
    const wanted = Math.max(floorSeconds, windowSeconds / HISTORY_TARGET_POINTS)
    return HISTORY_RESOLUTION_STEPS.find((step) => step >= wanted) ?? HISTORY_RESOLUTION_STEPS.at(-1)!
}

function alignToFloor(resolutionSeconds: number, floorSeconds: number): number {
    return floorSeconds >= MINUTE_SECONDS
        ? Math.ceil(resolutionSeconds / floorSeconds) * floorSeconds
        : resolutionSeconds
}

/**
 * Chooses the limiting tier and a resolution that the tier can really deliver. A relative preset such as
 * the last 24 hours keeps its familiar resolution when the data allows it, otherwise the resolution is
 * raised to what the oldest tier in the window stores. Buckets are never split, so a coarse tier always
 * yields a resolution that is a multiple of its bucket width.
 */
export function planHistory(input: HistoryPlanInput): HistoryPlan {
    const tier = limitingTier(input.startMs, input.nowMs, input.policy)
    const floor = tierResolutionFloor(tier, input.cadenceSeconds)
    const windowSeconds = (input.endMs - input.startMs) / 1000
    const preset = input.relativeSeconds === null ? undefined : PRESET_RESOLUTION_SECONDS[input.relativeSeconds]
    const requested = preset ?? automaticResolution(windowSeconds, floor)
    return { tier, resolutionSeconds: alignToFloor(Math.max(requested, floor), floor) }
}
