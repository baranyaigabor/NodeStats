import { useEffect, useState } from 'react'
import type { AccountEnergy, NodeEnergy } from '@fullstack-starter/shared'
import { readAccountEnergy, readNodeEnergy } from './energy-api'

const REFRESH_MS = 60_000

/** The three reports the cost card draws from. */
export interface EnergyReports {
    day: NodeEnergy
    month: NodeEnergy
    account: AccountEnergy
}

/** What the cost card can be showing. */
export type EnergyCostState =
    { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; reports: EnergyReports }

interface KeyedState {
    nodeId: string
    value: EnergyCostState
}

function failureMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : 'Could not load the energy cost.'
}

async function loadReports(nodeId: string, signal: AbortSignal): Promise<EnergyReports> {
    const [day, month, account] = await Promise.all([
        readNodeEnergy(nodeId, 'day', signal),
        readNodeEnergy(nodeId, 'month', signal),
        readAccountEnergy('month', signal),
    ])
    return { day, month, account }
}

/**
 * Loads the day, month and account reports of a node and refreshes them while the workspace is active.
 * A refresh that fails keeps the figures already shown.
 * @param nodeId Node to report on.
 * @param active Whether the workspace is visible and should poll.
 */
export function useEnergyCost(nodeId: string, active: boolean): EnergyCostState {
    const [state, setState] = useState<KeyedState>({ nodeId, value: { status: 'loading' } })

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        async function refresh() {
            try {
                const reports = await loadReports(nodeId, controller.signal)
                setState({ nodeId, value: { status: 'ready', reports } })
            } catch (cause) {
                if (controller.signal.aborted) return
                setState((previous) =>
                    previous.nodeId === nodeId && previous.value.status === 'ready'
                        ? previous
                        : { nodeId, value: { status: 'error', message: failureMessage(cause) } },
                )
            }
            if (!controller.signal.aborted) timer = setTimeout(refresh, REFRESH_MS)
        }
        void refresh()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [nodeId, active])

    return state.nodeId === nodeId ? state.value : { status: 'loading' }
}
