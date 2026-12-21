/**
 * The availability badge of a workload page. A container that does not run is told by what the engine reports, such
 * as `Exited (1)` or `Created`, and not by a word that says the page has no data. Everything here is pure.
 * @module
 */
import { containersOf } from './workload-deep/deep-model'
import type { DeepContainer } from './workload-deep/deep-sections'
import type { WorkloadTarget } from './workload-hierarchy'

/** Word of a workload whose data is missing or too old. */
export const UNAVAILABLE_STATUS = 'Unavailable'

/** What the badge shows. */
export interface WorkloadStatus {
    readonly label: string
    /** Whether the workload runs and its data is current, which decides the color of the dot. */
    readonly online: boolean
}

/** What the page knows about the workload. */
export interface WorkloadStatusInput {
    /** Whether the metrics of the page are a current observation. */
    readonly current: boolean
    /** Whether the workload is a group of others, such as a project or a namespace. */
    readonly aggregate: boolean
    /** Whether the `present` metric of the workload says it runs, `undefined` when the metric is missing. */
    readonly present: boolean | undefined
    /** Whether the page has the member list of an older agent to go by. */
    readonly hasMembers: boolean
    /** What the workload row itself says. */
    readonly running: boolean | undefined
    /** The container of the `workloadDeep` section that belongs to the workload. */
    readonly container?: DeepContainer
}

function capitalized(word: string): string {
    return word.charAt(0).toUpperCase() + word.slice(1)
}

/**
 * Words the state of a container that does not run.
 * @param container The container.
 * @returns The wording, or `undefined` when the container runs or its state is not known.
 */
export function stoppedContainerLabel(container: DeepContainer): string | undefined {
    const { state } = container
    if (state === undefined || state === 'unknown' || state === 'running') return undefined
    if (state === 'exited') {
        return container.lastExit === undefined ? 'Exited' : `Exited (${container.lastExit.code})`
    }
    return capitalized(state)
}

/**
 * Finds the container a workload page is about.
 * @param item The workload of the page.
 * @param containers Containers of the `workloadDeep` section.
 * @returns The container, or `undefined` when the report has none or the workload has several, as a pod can.
 */
export function containerOfWorkload(
    item: WorkloadTarget,
    containers: readonly DeepContainer[],
): DeepContainer | undefined {
    const matched = containersOf(item, containers)
    return matched.find(({ name }) => name === item.name) ?? (matched.length === 1 ? matched[0] : undefined)
}

/**
 * Decides the badge. The rules without a container report stay as they were: a workload without a current
 * observation is unavailable, a running one is running or available, the rest is stopped.
 * @param input What the page knows.
 */
export function workloadStatus(input: WorkloadStatusInput): WorkloadStatus {
    const stopped = !input.aggregate && input.container ? stoppedContainerLabel(input.container) : undefined
    if (stopped !== undefined) return { label: stopped, online: false }
    if (!input.current || (input.present === undefined && !input.hasMembers)) {
        return { label: UNAVAILABLE_STATUS, online: false }
    }
    const running = input.present === undefined ? input.running : input.present
    if (!running) return { label: 'Stopped', online: false }
    return { label: input.aggregate ? 'Available' : 'Running', online: true }
}
