'use client'

import { useState } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { Combobox } from '@/components/ui/combobox'
import { saveText } from './export-data'
import ExportDialog from './ExportDialog'
import TimeRangePicker from './TimeRangePicker'

const exportFormats = {
    csv: { label: 'CSV (.csv)', filename: 'nodestats-history.csv', mime: 'text/csv;charset=utf-8' },
    json: { label: 'JSON (.json)', filename: 'nodestats-history.json', mime: 'application/json' },
    prom: { label: 'Prometheus (.prom)', filename: 'nodestats-local.prom', mime: 'text/plain' },
} as const
export type ExportFormat = keyof typeof exportFormats
const formatOptions = (Object.keys(exportFormats) as ExportFormat[]).map((value) => ({
    value,
    label: exportFormats[value].label,
}))

export const exportByteLimit = 32 * 1024 * 1024
export const largeExportMessage = 'The export is too large. Select a shorter time range.'

export default function MetricsExportDialog({
    title,
    range,
    disabled,
    snapshotNote,
    historyNote,
    snapshotFilename = 'nodestats-local.prom',
    readHistory,
    readSnapshot,
}: {
    title: string
    range: MonitorHistoryRange
    disabled: boolean
    snapshotNote: string
    historyNote?: string
    snapshotFilename?: string
    readHistory: (range: MonitorHistoryRange, format: Exclude<ExportFormat, 'prom'>) => string | Promise<string>
    readSnapshot: () => string
}) {
    const [open, setOpen] = useState(false)
    const [exportRange, setExportRange] = useState(range)
    const [format, setFormat] = useState<ExportFormat>('csv')
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')

    async function runExport() {
        if (pending || disabled) return
        setError('')
        setPending(true)
        try {
            const { filename, mime } = exportFormats[format]
            const text = format === 'prom' ? readSnapshot() : await readHistory(exportRange, format)
            if (!text.trim()) throw new Error('No metrics are available for this export.')
            if (new Blob([text]).size > exportByteLimit) throw new Error(largeExportMessage)
            if (await saveText(format === 'prom' ? snapshotFilename : filename, mime, text)) setOpen(false)
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not save metrics export.')
        } finally {
            setPending(false)
        }
    }

    return (
        <ExportDialog
            title={title}
            description='Choose which metrics to save and the file format.'
            disabled={disabled}
            open={open}
            setOpen={setOpen}
            pending={pending}
            error={error}
            onOpen={() => {
                setExportRange(range)
                setError('')
            }}
            runExport={runExport}
        >
            <Combobox
                label='File format'
                value={format}
                options={formatOptions}
                disabled={pending}
                onChange={(next) => {
                    setFormat(next)
                    setError('')
                }}
            />
            {format === 'prom' ? (
                <p className='!mt-0 text-xs'>{snapshotNote}</p>
            ) : (
                <fieldset className='min-w-0 space-y-2' disabled={pending}>
                    <legend className='text-[13px]'>Time range</legend>
                    <TimeRangePicker value={exportRange} onChange={setExportRange} fullWidth />
                    {historyNote && <p className='text-xs'>{historyNote}</p>}
                </fieldset>
            )}
        </ExportDialog>
    )
}
