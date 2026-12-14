'use client'

import { useEffect, useState } from 'react'
import type { CompareChannelId } from './compare-channels'
import { loadCompare, type CompareLoad } from './compare-data'
import { monitorCompareIo } from './compare-io'
import type { ResolvedTarget } from './compare-selection'

/** What the chart area has to show right now. */
export type CompareLoadState =
    | { readonly status: 'idle' }
    | { readonly status: 'loading' }
    | { readonly status: 'ready'; readonly load: CompareLoad }
    | { readonly status: 'error'; readonly message: string }

const IDLE: CompareLoadState = { status: 'idle' }
const LOADING: CompareLoadState = { status: 'loading' }

function requestKey(targets: readonly ResolvedTarget[], channel: CompareChannelId, from: string, to: string): string {
    return JSON.stringify([targets.map(({ id }) => id), channel, from, to])
}

/**
 * Loads the traces of a comparison and reloads them whenever the targets, channel or fixed window change.
 * A superseded request is aborted, so a slow answer can never overwrite a newer one.
 * @param targets Resolved targets, memoized by the caller. `null` while the inventory is not known.
 * @param channel Channel to plot.
 * @param from Start of the fixed window.
 * @param to End of the fixed window.
 */
export function useCompareLoad(
    targets: readonly ResolvedTarget[] | null,
    channel: CompareChannelId,
    from: string,
    to: string,
): CompareLoadState {
    const key = targets ? requestKey(targets, channel, from, to) : ''
    const [state, setState] = useState<{ key: string; value: CompareLoadState }>({ key: '', value: IDLE })

    useEffect(() => {
        if (!targets?.length) return
        const controller = new AbortController()
        const request = { targets, channels: [channel], window: { from, to }, io: monitorCompareIo }
        loadCompare({ ...request, signal: controller.signal })
            .then((load) => setState({ key, value: { status: 'ready', load } }))
            .catch((failure: unknown) => {
                if (controller.signal.aborted) return
                const message = failure instanceof Error ? failure.message : 'The comparison could not be loaded.'
                setState({ key, value: { status: 'error', message } })
            })
        return () => controller.abort()
    }, [targets, channel, from, to, key])

    if (!targets?.length) return IDLE
    return state.key === key ? state.value : LOADING
}
