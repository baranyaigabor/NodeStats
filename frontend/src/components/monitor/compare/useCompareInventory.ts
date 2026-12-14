'use client'

import { useCallback, useEffect, useState } from 'react'
import type { MonitorNode } from '@fullstack-starter/shared'
import { monitor, type Tree } from '../data'

/** Nodes the signed-in account can compare. */
export type CompareInventory =
    | { readonly status: 'loading' }
    | { readonly status: 'ready'; readonly nodes: readonly MonitorNode[] }
    | { readonly status: 'error'; readonly message: string }

/** Inventory together with the action that reloads it. */
export interface InventoryHandle {
    readonly inventory: CompareInventory
    readonly reload: () => void
}

const LOADING: CompareInventory = { status: 'loading' }

/**
 * Reads the node tree of the signed-in account. Nothing else in a comparison is requested before the tree
 * says which nodes belong to the account.
 * @param account Id of the signed-in account. The tree is read again when it changes.
 */
export function useCompareInventory(account: string): InventoryHandle {
    const [attempt, setAttempt] = useState(0)
    const [result, setResult] = useState<{ scope: string; value: CompareInventory }>({ scope: '', value: LOADING })
    const scope = `${account}:${attempt}`

    useEffect(() => {
        const controller = new AbortController()
        monitor<Tree>('/tree', 'GET', undefined, controller.signal)
            .then((tree) => setResult({ scope, value: { status: 'ready', nodes: tree.nodes } }))
            .catch((failure: unknown) => {
                if (controller.signal.aborted) return
                const message = failure instanceof Error ? failure.message : 'The nodes could not be loaded.'
                setResult({ scope, value: { status: 'error', message } })
            })
        return () => controller.abort()
    }, [scope])

    const reload = useCallback(() => setAttempt((value) => value + 1), [])
    return { inventory: result.scope === scope ? result.value : LOADING, reload }
}
