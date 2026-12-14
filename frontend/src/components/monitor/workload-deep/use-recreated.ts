import { useState } from 'react'
import { detectRecreated, type RecreatedState } from './deep-model'
import type { DeepContainer } from './deep-sections'

const EMPTY_STATE: RecreatedState = { signature: '', instances: new Map(), recreated: new Set() }

function signatureOf(containers: readonly DeepContainer[]): string {
    return containers.map(({ id, instance }) => `${id}|${instance ?? ''}`).join('\n')
}

/**
 * Remembers which containers got a new instance while the view was open. A new instance under the same stable id is a
 * recreated container: its counters and its exit belong to it alone. The memory lives in the view only and is bounded
 * by the number of containers of a report.
 * @param containers Containers of the latest report.
 * @returns Ids of the containers that were recreated since the view opened.
 */
export function useRecreatedContainers(containers: readonly DeepContainer[]): ReadonlySet<string> {
    const [state, setState] = useState(EMPTY_STATE)
    const signature = signatureOf(containers)
    if (signature !== state.signature) setState(detectRecreated(state, containers, signature))
    return state.recreated
}
