'use client'

import { useEffect, useRef, useState } from 'react'
import { COMPARE_CHANNEL_IDS } from './compare-channels'
import { loadCompare } from './compare-data'
import { monitorCompareIo, monitorLogCacheIo } from './compare-io'
import type { CompareWindow } from './compare-link'
import type { ResolvedTarget } from './compare-selection'
import { buildSnapshot } from './snapshot-builder'
import { APP_VERSION, currentZone } from './snapshot-environment'
import { collectLogs, type LogPolicy } from './snapshot-logs'
import { clock } from '../data'
import { saveBinary } from '../export-data'
import ExportDialog from '../ExportDialog'

const NO_METRICS_MESSAGE = 'No metrics were found for the selected items in this time window.'

/**
 * Starts the incident snapshot export. The dialog explains what the archive holds; the archive is built in the
 * browser from freshly loaded history of every channel, not only the one that is on screen.
 * @param props.targets Selected nodes and workloads of the signed-in account.
 * @param props.window Fixed window of the comparison.
 * @param props.logPolicy Tells whether a node allows reading logs.
 * @param props.open Dialog state, controlled by the page so the command palette can open it.
 * @param props.setOpen Updates the dialog state.
 */
export default function CompareSnapshotExport({
    targets,
    window,
    logPolicy,
    open,
    setOpen,
}: {
    targets: readonly ResolvedTarget[]
    window: CompareWindow
    logPolicy: LogPolicy
    open: boolean
    setOpen: (open: boolean) => void
}) {
    const [includeLogs, setIncludeLogs] = useState(true)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')
    const running = useRef<AbortController | null>(null)

    useEffect(() => () => running.current?.abort(), [])

    async function runExport() {
        if (pending) return
        setError('')
        setPending(true)
        const controller = new AbortController()
        running.current = controller
        try {
            const load = await loadCompare({
                targets,
                channels: COMPARE_CHANNEL_IDS,
                window,
                io: monitorCompareIo,
                signal: controller.signal,
            })
            if (!load.traces.length) throw new Error(NO_METRICS_MESSAGE)
            const logs = await collectLogs({
                targets,
                include: includeLogs,
                policy: logPolicy,
                io: monitorLogCacheIo,
                signal: controller.signal,
            })
            const generatedAt = new Date()
            const snapshot = buildSnapshot({
                window,
                targets,
                traces: load.traces,
                logs,
                notices: load.notices,
                generatedAt,
                appVersion: APP_VERSION,
                zone: currentZone(generatedAt),
            })
            saveBinary(snapshot.filename, snapshot.mime, snapshot.archive)
            setOpen(false)
        } catch (failure) {
            if (!controller.signal.aborted) {
                setError(failure instanceof Error ? failure.message : 'The snapshot could not be created.')
            }
        } finally {
            if (running.current === controller) running.current = null
            if (!controller.signal.aborted) setPending(false)
        }
    }

    return (
        <ExportDialog
            title='Export snapshot'
            description='Download a ZIP archive with the metrics of the selected items for the fixed time window.'
            triggerLabel='Export snapshot'
            actionLabel='Download snapshot'
            disabled={!targets.length}
            open={open}
            setOpen={setOpen}
            pending={pending}
            error={error}
            onOpen={() => setError('')}
            runExport={runExport}
        >
            <dl className='compare-export-facts'>
                <dt>Window</dt>
                <dd>
                    {clock(Date.parse(window.from), true)} – {clock(Date.parse(window.to), true)}
                </dd>
                <dt>Items</dt>
                <dd>{targets.map(({ name }) => name).join(', ')}</dd>
                <dt>Contents</dt>
                <dd>manifest.json, metrics as JSON and CSV for CPU, memory and network, and log excerpts.</dd>
            </dl>
            <label className='compare-option'>
                <input
                    type='checkbox'
                    checked={includeLogs}
                    disabled={pending}
                    onChange={(event) => setIncludeLogs(event.target.checked)}
                />
                <span>Include log excerpts when they are already cached</span>
            </label>
            <p className='compare-muted'>
                Logs are never requested from your hosts. Excerpts that are not cached are listed in the manifest with
                the reason.
            </p>
        </ExportDialog>
    )
}
