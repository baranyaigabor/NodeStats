import type { MonitorWorkload } from '@fullstack-starter/shared'
import type { SourceNote } from '../insights/source-status'
import type { EngineAccess, WorkloadDeepReading } from './deep-sections'

/** Engines the deep report names, with the wording of their title. */
const ENGINE_NAMES = { docker: 'Docker', kubernetes: 'Kubernetes' } as const

type EngineKey = keyof typeof ENGINE_NAMES

/**
 * Words what an engine access state means for the report. Only `available` and `unsupported` are final answers, the
 * others prove nothing about the objects of that engine.
 * @param engine Name of the engine as shown.
 * @param access What the agent could read.
 * @returns The note, or `undefined` for an engine that was read.
 */
export function describeEngineAccess(engine: string, access: EngineAccess): SourceNote | undefined {
    switch (access) {
        case 'available':
            return undefined
        case 'unavailable':
            return {
                tone: 'info',
                title: `${engine} is not running`,
                detail: `The agent could not reach ${engine}. Containers of it are missing from this report, which does not mean they are gone.`,
            }
        case 'denied':
            return {
                tone: 'danger',
                title: `${engine} is not readable`,
                detail: `The agent has no permission to read ${engine}. Give its user access to the engine to see exits and claims.`,
            }
        case 'unsupported':
            return {
                tone: 'info',
                title: `${engine} is not available on this platform`,
                detail: 'Nothing is missing here.',
            }
        case 'unknown':
            return {
                tone: 'info',
                title: `${engine} was not probed yet`,
                detail: 'The agent has not tried to read this engine yet. This is not the same as no workloads.',
            }
        default: {
            const unreachable: never = access
            return unreachable
        }
    }
}

/**
 * Notes for the engines of the report that were not read. A workload view only concerns the engine of the selected
 * workload, so another engine that is not running, such as Kubernetes beside a Docker workload, is not worth a note.
 * @param reading The `workloadDeep` reading.
 * @param kind Engine of the selected workload. Leave it out on a host level view to get a note for every engine.
 */
export function engineNotes(reading: WorkloadDeepReading, kind?: MonitorWorkload['kind']): SourceNote[] {
    return (Object.keys(ENGINE_NAMES) as EngineKey[]).flatMap((key) => {
        if (kind !== undefined && kind !== key) return []
        const access = reading.engines[key]
        const note = access === undefined ? undefined : describeEngineAccess(ENGINE_NAMES[key], access)
        return note ? [note] : []
    })
}
