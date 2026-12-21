/**
 * Keys of the per workload network metrics the agent samples for Docker containers and their rollups.
 * @module
 */

/** Directions of a workload network rate: bytes received and bytes sent. */
export const WORKLOAD_NETWORK_DIRECTIONS = ['rx', 'tx'] as const
export type WorkloadNetworkDirection = (typeof WORKLOAD_NETWORK_DIRECTIONS)[number]

/** Unit of a workload network rate. */
export const WORKLOAD_NETWORK_UNIT = 'B/s'

/** The metric keys of one workload, derived from the key prefix `workload.docker.<id>`. */
export interface WorkloadNetworkKeys {
    /** Bytes per second received over every interface of the workload. */
    readonly rx: string
    /** Bytes per second sent over every interface of the workload. */
    readonly tx: string
    /** Running containers whose counters make up the rates. Present on rollups (project, service, runtime) only. */
    readonly coverageRepresented: string
    /** Running containers the rollup expects. Present on rollups only. */
    readonly coverageExpected: string
}

/**
 * Builds the network metric keys of a Docker workload. A missing reading is reported by the agent as a metric
 * without a value and a reason, never as zero, so a consumer must treat a `null` value as unknown.
 * @param workloadId Id of the workload as it appears in its `present` metric, `workload.docker.<id>`.
 */
export function workloadNetworkKeys(workloadId: string): WorkloadNetworkKeys {
    return {
        rx: `${workloadId}.network.rx`,
        tx: `${workloadId}.network.tx`,
        coverageRepresented: `${workloadId}.network.coverage.represented`,
        coverageExpected: `${workloadId}.network.coverage.expected`,
    }
}
