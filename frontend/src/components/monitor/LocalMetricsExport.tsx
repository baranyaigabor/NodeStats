'use client'

import { prometheusSnapshot, type MonitorHistoryRange } from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import type { Sample } from './data'
import { inspectedCsv, type ExportTrace } from './export-data'
import { historyKeyBatches } from './monitor-queries'
import { timeRangeBounds } from './timeRange'
import MetricsExportDialog, { exportByteLimit, largeExportMessage, type ExportFormat } from './MetricsExportDialog'

export default function LocalMetricsExport({
    nodeId,
    range,
    sample,
}: {
    nodeId: string
    range: MonitorHistoryRange
    sample?: Sample | null
}) {
    return (
        <MetricsExportDialog
            title='Export local metrics'
            range={range}
            disabled={!sample?.at}
            snapshotNote='Exports the latest sample as a Prometheus snapshot.'
            readSnapshot={() => (sample?.at ? prometheusSnapshot(sample.metrics, sample.at) : '')}
            readHistory={(selected, format) => (sample ? exportHistory(nodeId, sample, selected, format) : '')}
        />
    )
}

async function exportHistory(
    source: string,
    sample: Sample,
    range: MonitorHistoryRange,
    format: Exclude<ExportFormat, 'prom'>,
) {
    const desktop = desktopPlatform()
    if (!desktop) throw new Error('Local metrics history is only available in the desktop app.')
    const { start, end } = timeRangeBounds(range)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start)
        throw new Error('Choose a valid time range.')
    const units = new Map(sample.metrics.map(({ key, unit }) => [key, unit]))
    const exported: ExportTrace[] = []
    let size = 0
    for (const keys of historyKeyBatches([...units.keys()])) {
        const { series, resolutionSeconds } = await desktop.localSeries(start, end, keys, typeof range === 'string')
        const traces = keys.flatMap((key) => {
            const points = series[key]?.map(({ at, value, max }) => ({
                t: Date.parse(at),
                value,
                ...(resolutionSeconds > 2 ? { peak: max } : {}),
            }))
            return points?.length ? [{ source, key, unit: units.get(key) ?? '', points }] : []
        })
        size += new Blob([format === 'csv' ? inspectedCsv(traces) : JSON.stringify(traces)]).size
        if (size > exportByteLimit) throw new Error(largeExportMessage)
        for (const trace of traces) exported.push(trace)
    }
    if (!exported.length) throw new Error('No retained readings were found in this time range.')
    return format === 'csv'
        ? inspectedCsv(exported)
        : JSON.stringify({ from: new Date(start).toISOString(), to: new Date(end).toISOString(), series: exported })
}
