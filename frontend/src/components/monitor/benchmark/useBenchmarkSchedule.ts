import { useCallback, useEffect, useState } from 'react'
import { desktopPlatform, type LocalBenchmarkSchedule, type LocalBenchmarkSchedulePatch } from '@/lib/native/desktop'

/** The opt-in schedule of the local standard benchmark together with the action that changes it. */
export type BenchmarkScheduleController = {
    schedule: LocalBenchmarkSchedule | undefined
    busy: boolean
    error: string
    update: (patch: LocalBenchmarkSchedulePatch) => Promise<void>
}

/**
 * Reads and changes the schedule of the local benchmark. A shell that predates the schedule gives no schedule at
 * all, so the panel shows nothing instead of controls that cannot work.
 * @param enabled Whether the node is the local desktop machine, the only one that has a schedule.
 */
export function useBenchmarkSchedule(enabled: boolean): BenchmarkScheduleController {
    const [schedule, setSchedule] = useState<LocalBenchmarkSchedule>()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')

    useEffect(() => {
        const platform = enabled ? desktopPlatform() : undefined
        if (!platform?.localBenchmarkSchedule) return
        let current = true
        platform
            .localBenchmarkSchedule()
            .then((value) => {
                if (current) setSchedule(value)
            })
            .catch(() => undefined)
        return () => {
            current = false
        }
    }, [enabled])

    const update = useCallback(async (patch: LocalBenchmarkSchedulePatch) => {
        const platform = desktopPlatform()
        if (!platform?.setLocalBenchmarkSchedule) return
        setBusy(true)
        setError('')
        try {
            setSchedule(await platform.setLocalBenchmarkSchedule(patch))
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not change the schedule.')
        } finally {
            setBusy(false)
        }
    }, [])

    return { schedule, busy, error, update }
}
