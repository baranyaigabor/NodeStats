import { useEffect, useMemo, useState } from 'react'
import { type BenchmarkComparison, type BenchmarkRun } from '@fullstack-starter/shared'
import { canCompare, latestComparablePair, toggleRun } from './benchmark-model'
import { runModeOf } from './benchmark-modes'
import { benchmarkTransportFor } from './benchmark-client'
import type { BenchmarkPeer } from './benchmark-transport'

/** What the comparison area can be showing. */
export type ComparisonState =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ready'; comparison: BenchmarkComparison }

/** The selection of runs, the other hosts that can contribute and the comparison of the selection. */
export type BenchmarkComparisonController = {
    selected: readonly string[]
    comparison: ComparisonState
    peers: readonly BenchmarkPeer[]
    peerMessage: string
    toggle: (runId: string) => void
    remove: (runId: string) => void
    clear: () => void
    addPeerRun: (peerId: string) => Promise<void>
}

type Keyed<T> = { nodeId: string; value: T }

function failure(cause: unknown, fallback: string): string {
    return cause instanceof Error ? cause.message : fallback
}

/**
 * Keeps the runs a user selected for comparison, reads their comparison from the server and lets runs of other
 * hosts of the account join the selection. By default the two newest successful runs of one test version are
 * selected once the history has arrived.
 * @param nodeId The node whose history is shown.
 * @param runs The history of the node, if it was read.
 * @param active Whether the workspace is visible.
 * @param local Whether the node is the local desktop machine, whose comparison is computed from its kept runs.
 */
export function useBenchmarkComparison(
    nodeId: string,
    runs: readonly BenchmarkRun[] | undefined,
    active: boolean,
    local = false,
): BenchmarkComparisonController {
    const transport = useMemo(() => benchmarkTransportFor(nodeId, local), [nodeId, local])
    const [selection, setSelection] = useState<Keyed<readonly string[] | undefined>>({ nodeId, value: undefined })
    const [result, setResult] = useState<Keyed<ComparisonState>>({ nodeId, value: { status: 'idle' } })
    const [peers, setPeers] = useState<Keyed<readonly BenchmarkPeer[]>>({ nodeId, value: [] })
    const [peerMessage, setPeerMessage] = useState('')

    const own = selection.nodeId === nodeId ? selection.value : undefined
    const selected = own ?? (runs ? latestComparablePair(runs) : [])
    const key = selected.join(',')

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        transport
            .readPeers(controller.signal)
            .then((list) => setPeers({ nodeId, value: list }))
            .catch(() => undefined)
        return () => controller.abort()
    }, [nodeId, active, transport])

    useEffect(() => {
        if (key === '') return
        const controller = new AbortController()
        transport
            .compare(key.split(','), controller.signal)
            .then((comparison) => setResult({ nodeId, value: { status: 'ready', comparison } }))
            .catch((cause) => {
                if (!controller.signal.aborted) {
                    setResult({
                        nodeId,
                        value: { status: 'error', message: failure(cause, 'Could not compare the runs.') },
                    })
                }
            })
        return () => controller.abort()
    }, [nodeId, key, transport])

    const change = (next: readonly string[]) => {
        setPeerMessage('')
        setSelection({ nodeId, value: next })
        if (next.length === 0) setResult({ nodeId, value: { status: 'idle' } })
        else setResult({ nodeId, value: { status: 'loading' } })
    }

    async function addPeerRun(peerId: string): Promise<void> {
        setPeerMessage('')
        try {
            const history = await transport.readPeerHistory(peerId)
            const candidates = history.runs.filter((entry) => canCompare(entry) && runModeOf(entry) === 'standard')
            const reference =
                result.nodeId === nodeId && result.value.status === 'ready' ? result.value.comparison.testVersion : null
            const run = candidates.find((entry) => entry.testVersion === reference) ?? candidates[0]
            if (!run) {
                setPeerMessage('That host has no successful standard benchmark run to compare yet.')
                return
            }
            change(selected.includes(run.id) ? selected : toggleRun(selected, run.id))
        } catch (cause) {
            setPeerMessage(failure(cause, 'Could not read the runs of that host.'))
        }
    }

    const stored: ComparisonState = result.nodeId === nodeId ? result.value : { status: 'idle' }
    const comparison: ComparisonState =
        key === '' ? { status: 'idle' } : stored.status === 'idle' ? { status: 'loading' } : stored
    return {
        selected,
        comparison,
        peers: peers.nodeId === nodeId ? peers.value : [],
        peerMessage,
        toggle: (runId) => change(toggleRun(selected, runId)),
        remove: (runId) => change(selected.filter((id) => id !== runId)),
        clear: () => change([]),
        addPeerRun,
    }
}
