'use client'

import { useEffect, useMemo, useRef } from 'react'
import { usePaletteProvider } from '@/components/palette/palette-context'
import type { PaletteProvider } from '@/components/palette/palette-types'
import { useSession } from '@/lib/use-session'
import type { LogTarget } from './log-target'
import { logsPaletteEntry } from './logs-palette-entry'

/**
 * Registers the Open logs entry of the workload in view while its log panel is mounted. The panel owns the stream,
 * so the entry exists exactly as long as there is a log to open, and it belongs to the signed-in account.
 * @param nodeId Node of the workload.
 * @param target The workload whose log is shown.
 * @param open Brings the log view into focus and starts a stream.
 */
export function useLogsPalette(nodeId: string, target: LogTarget, open: () => void): void {
    const account = useSession().data?.user.id ?? null
    const latest = useRef(open)
    useEffect(() => {
        latest.current = open
    })
    const provider = useMemo<PaletteProvider | null>(
        () =>
            account === null
                ? null
                : {
                      id: `logs:${nodeId}:${target.id}`,
                      account,
                      entries: [logsPaletteEntry(nodeId, target, () => latest.current())],
                  },
        [account, nodeId, target],
    )
    usePaletteProvider(provider)
}
