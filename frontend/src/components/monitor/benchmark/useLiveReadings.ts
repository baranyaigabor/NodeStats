import { useEffect, useState } from 'react'
import type { BenchmarkRun } from '@fullstack-starter/shared'
import { liveKeysFor, seriesReaderFor } from './benchmark-series'
import { liveRows, type LiveKeys, type LiveRow } from './load-live'

/** Time between two reads of the metric history while a load run is going. */
export const LIVE_POLL_MS = 5_000

const MAX_KEYS_PER_KIND = 10

/** What the live chart can be showing. */
export type LiveReadings = { rows: LiveRow[]; available: boolean }

type Keyed = { runId: string; value: LiveReadings }

const NOTHING: LiveReadings = { rows: [], available: true }

function limited(keys: LiveKeys): LiveKeys {
    return { temperature: keys.temperature.slice(0, MAX_KEYS_PER_KIND), fan: keys.fan.slice(0, MAX_KEYS_PER_KIND) }
}

/**
 * Reads the temperature and the fan speed of a host from its metric history while a load run is going. The keys are
 * looked up once, the history is read every few seconds from the start of the run, and a host that offers none of
 * them leaves the chart empty and says so instead of failing.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 * @param run The active run, or `undefined` when none is going.
 */
export function useLiveReadings(nodeId: string, local: boolean, run: BenchmarkRun | undefined): LiveReadings {
    const [state, setState] = useState<Keyed>({ runId: '', value: NOTHING })
    const runId = run?.id
    const startedAt = run?.startedAt

    useEffect(() => {
        if (!runId || !startedAt) return
        const controller = new AbortController()
        const startMs = Date.parse(startedAt)
        let timer: ReturnType<typeof setTimeout> | undefined
        async function poll(keys: LiveKeys) {
            const names = [...keys.temperature, ...keys.fan]
            const batch = await seriesReaderFor(nodeId, local)(startMs, Date.now(), names, controller.signal).catch(
                () => undefined,
            )
            if (controller.signal.aborted) return
            if (batch && runId) {
                setState({ runId, value: { rows: liveRows(batch.series, keys, startMs), available: true } })
            }
            timer = setTimeout(() => void poll(keys), LIVE_POLL_MS)
        }
        liveKeysFor(nodeId, local, controller.signal)
            .then(limited)
            .then((keys) => {
                if (controller.signal.aborted || !runId) return
                if (keys.temperature.length + keys.fan.length === 0) {
                    setState({ runId, value: { rows: [], available: false } })
                    return
                }
                void poll(keys)
            })
            .catch(() => {
                if (!controller.signal.aborted && runId) setState({ runId, value: { rows: [], available: false } })
            })
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [nodeId, local, runId, startedAt])

    return state.runId === runId ? state.value : NOTHING
}
