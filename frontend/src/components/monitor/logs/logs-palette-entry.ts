/**
 * The palette entry of the live log.
 * @module
 */
import type { PaletteEntry } from '@/components/palette/palette-types'
import type { LogTarget } from './log-target'

/** Title of the entry that starts the live log. */
export const OPEN_LOGS_TITLE = 'Open logs'

const KEYWORDS = ['logs', 'log', 'tail', 'stream', 'live', 'output', 'stdout', 'stderr', 'follow'] as const

/**
 * The palette entry that opens the live log of the workload in view.
 * @param nodeId Node of the workload.
 * @param target The workload whose log is shown.
 * @param open Brings the log view into focus and starts a stream.
 */
export function logsPaletteEntry(nodeId: string, target: LogTarget, open: () => void): PaletteEntry {
    return {
        id: `logs:open:${nodeId}:${target.id}`,
        kind: 'action',
        title: OPEN_LOGS_TITLE,
        subtitle: target.name,
        badge: 'Live log',
        keywords: [...KEYWORDS, target.name],
        icon: 'logs',
        availability: () => ({ enabled: true }),
        run: open,
    }
}
