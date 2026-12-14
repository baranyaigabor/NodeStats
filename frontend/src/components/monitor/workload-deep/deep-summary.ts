import { judgeClaim, judgeContainer, type ContainerVerdict } from './deep-model'
import type { DeepClaim, DeepContainer } from './deep-sections'

/** Counts of what needs attention in the containers and claims of a workload. */
export interface DeepSummary {
    readonly containers: number
    readonly oomKilled: number
    readonly crashLoop: number
    readonly imagePull: number
    readonly waiting: number
    readonly restarted: number
    readonly claims: number
    readonly fullClaims: number
    readonly unmeasuredClaims: number
}

function countVerdict(containers: readonly DeepContainer[], verdict: ContainerVerdict): number {
    return containers.filter((container) => judgeContainer(container) === verdict).length
}

/**
 * Counts what needs attention. A claim without measured usage is counted apart and is never read as empty.
 * @param containers Containers of the workload.
 * @param claims Claims of the workload.
 */
export function summarizeDeep(containers: readonly DeepContainer[], claims: readonly DeepClaim[]): DeepSummary {
    const views = claims.map(judgeClaim)
    return {
        containers: containers.length,
        oomKilled: countVerdict(containers, 'oom-killed'),
        crashLoop: countVerdict(containers, 'crash-loop'),
        imagePull: countVerdict(containers, 'image-pull'),
        waiting: countVerdict(containers, 'waiting'),
        restarted: countVerdict(containers, 'restarted'),
        claims: claims.length,
        fullClaims: views.filter(({ tone }) => tone === 'danger').length,
        unmeasuredClaims: views.filter(({ percent }) => percent === undefined).length,
    }
}
