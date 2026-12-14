import { useCallback, useEffect, useRef, useState } from 'react'
import { type ProcessWatch } from '@fullstack-starter/shared'
import { addProcessWatch, readProcessWatches, removeProcessWatch } from './process-watch-client'

/** How often the watches are read again while the workspace is visible. */
export const WATCH_REFRESH_MS = 60_000

/** What the selector can be showing of the watches. */
export type WatchesState =
    { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; watches: ProcessWatch[] }

type Keyed = { nodeId: string; value: WatchesState }

/** The watches of the account together with the actions on them. */
export type ProcessWatchController = {
    state: WatchesState
    /** Name or id the pending action concerns, so its button can say it is working. */
    pending: string | undefined
    actionError: string
    watch: (processName: string) => Promise<void>
    unwatch: (watchId: string) => Promise<void>
}

function failure(cause: unknown, fallback: string): string {
    return cause instanceof Error ? cause.message : fallback
}

/**
 * Reads the watched processes of the account while the workspace is visible and adds or removes a watch. A
 * failed refresh keeps the list already shown, and the list of one node view is never shown for another.
 * @param nodeId The node the selector belongs to.
 * @param active Whether the workspace is visible and should read.
 */
export function useProcessWatches(nodeId: string, active: boolean): ProcessWatchController {
    const [keyed, setKeyed] = useState<Keyed>({ nodeId, value: { status: 'loading' } })
    const [pending, setPending] = useState<string | undefined>()
    const [actionError, setActionError] = useState('')
    const refresh = useRef<() => void>(() => undefined)

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        async function read() {
            try {
                const watches = await readProcessWatches(controller.signal)
                setKeyed({ nodeId, value: { status: 'ready', watches } })
            } catch (cause) {
                if (controller.signal.aborted) return
                setKeyed((previous) =>
                    previous.nodeId === nodeId && previous.value.status === 'ready'
                        ? previous
                        : {
                              nodeId,
                              value: { status: 'error', message: failure(cause, 'Could not load the watches.') },
                          },
                )
            }
            if (!controller.signal.aborted) timer = setTimeout(read, WATCH_REFRESH_MS)
        }
        refresh.current = () => {
            clearTimeout(timer)
            void read()
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [nodeId, active])

    const run = useCallback(async (key: string, action: () => Promise<void>, fallback: string) => {
        setPending(key)
        setActionError('')
        try {
            await action()
            refresh.current()
        } catch (cause) {
            setActionError(failure(cause, fallback))
        } finally {
            setPending(undefined)
        }
    }, [])

    const watch = useCallback(
        (processName: string) =>
            run(
                processName,
                async () => void (await addProcessWatch(nodeId, processName)),
                'Could not watch the process.',
            ),
        [nodeId, run],
    )
    const unwatch = useCallback(
        (watchId: string) => run(watchId, () => removeProcessWatch(watchId), 'Could not stop watching the process.'),
        [run],
    )

    const state: WatchesState = keyed.nodeId === nodeId ? keyed.value : { status: 'loading' }
    return { state, pending, actionError, watch, unwatch }
}
