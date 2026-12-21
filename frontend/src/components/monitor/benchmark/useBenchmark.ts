import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type BenchmarkRun, type BenchmarkStartInput } from '@fullstack-starter/shared'
import { activeRunOf, pollDelayMs } from './benchmark-model'
import { benchmarkTransportFor } from './benchmark-client'

/** What the panel can be showing of the history. */
export type BenchmarkHistoryState =
    { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; runs: BenchmarkRun[] }

type Keyed = { nodeId: string; value: BenchmarkHistoryState }

/** The history of a node together with the actions on it. */
export type BenchmarkController = {
    history: BenchmarkHistoryState
    activeRun: BenchmarkRun | undefined
    busy: boolean
    actionError: string
    actionCode: string | undefined
    start: (input: BenchmarkStartInput) => Promise<boolean>
    cancel: (runId: string) => Promise<void>
}

function failure(cause: unknown, fallback: string): string {
    return cause instanceof Error ? cause.message : fallback
}

function codeOf(cause: unknown): string | undefined {
    const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
    return typeof code === 'string' ? code : undefined
}

function merge(runs: readonly BenchmarkRun[], run: BenchmarkRun): BenchmarkRun[] {
    return runs.some((entry) => entry.id === run.id)
        ? runs.map((entry) => (entry.id === run.id ? run : entry))
        : [run, ...runs]
}

/**
 * Reads the benchmark history of a node while the workspace is visible, faster while a run is active, and
 * starts and cancels runs. A failed refresh keeps the history already shown, and the history of one node or
 * account is never shown for another.
 * @param nodeId The node to follow.
 * @param active Whether the workspace is visible and should poll.
 * @param local Whether the node is the local desktop machine, which is benchmarked through the desktop shell and not the server.
 */
export function useBenchmark(nodeId: string, active: boolean, local = false): BenchmarkController {
    const transport = useMemo(() => benchmarkTransportFor(nodeId, local), [nodeId, local])
    const [state, setState] = useState<Keyed>({ nodeId, value: { status: 'loading' } })
    const [busy, setBusy] = useState(false)
    const [action, setAction] = useState<{ message: string; code: string | undefined }>({
        message: '',
        code: undefined,
    })
    const refresh = useRef<() => void>(() => undefined)

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        let latest: BenchmarkRun[] = []
        async function read() {
            try {
                latest = (await transport.readHistory(controller.signal)).runs
                setState({ nodeId, value: { status: 'ready', runs: latest } })
            } catch (cause) {
                if (controller.signal.aborted) return
                setState((previous) =>
                    previous.nodeId === nodeId && previous.value.status === 'ready'
                        ? previous
                        : {
                              nodeId,
                              value: { status: 'error', message: failure(cause, 'Could not load the history.') },
                          },
                )
            }
            const delay = pollDelayMs(latest, document.hidden)
            if (!controller.signal.aborted) timer = setTimeout(read, delay ?? 15_000)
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
    }, [nodeId, active, transport])

    const start = useCallback(
        async (input: BenchmarkStartInput) => {
            setBusy(true)
            setAction({ message: '', code: undefined })
            try {
                const run = await transport.start(input)
                if (run === undefined) return false
                setState((previous) => ({
                    nodeId,
                    value: {
                        status: 'ready',
                        runs: merge(previous.value.status === 'ready' ? previous.value.runs : [], run),
                    },
                }))
                refresh.current()
                return true
            } catch (cause) {
                setAction({ message: failure(cause, 'Could not start the benchmark.'), code: codeOf(cause) })
                return false
            } finally {
                setBusy(false)
            }
        },
        [nodeId, transport],
    )

    const cancel = useCallback(
        async (runId: string) => {
            setBusy(true)
            setAction({ message: '', code: undefined })
            try {
                const run = await transport.cancel(runId)
                setState((previous) =>
                    previous.value.status === 'ready'
                        ? { nodeId, value: { status: 'ready', runs: merge(previous.value.runs, run) } }
                        : previous,
                )
                refresh.current()
            } catch (cause) {
                setAction({ message: failure(cause, 'Could not cancel the benchmark.'), code: codeOf(cause) })
            } finally {
                setBusy(false)
            }
        },
        [nodeId, transport],
    )

    const history: BenchmarkHistoryState = state.nodeId === nodeId ? state.value : { status: 'loading' }
    return {
        history,
        activeRun: history.status === 'ready' ? activeRunOf(history.runs) : undefined,
        busy,
        actionError: action.message,
        actionCode: action.code,
        start,
        cancel,
    }
}
