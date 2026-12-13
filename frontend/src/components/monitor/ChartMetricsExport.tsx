'use client'

import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { chartPrometheusSnapshot, inspectedCsv, tracesInWindow, type ExportTrace } from './export-data'
import MetricsExportDialog from './MetricsExportDialog'
import { timeRangeBounds } from './timeRange'

export default function ChartMetricsExport({
    range,
    disabled,
    readTraces,
}: {
    range: MonitorHistoryRange
    disabled: boolean
    readTraces: () => ExportTrace[]
}) {
    return (
        <MetricsExportDialog
            title='Export chart metrics'
            range={range}
            disabled={disabled}
            historyNote='Includes data loaded in this chart.'
            snapshotNote='Exports the latest plotted reading for each series.'
            snapshotFilename='nodestats-chart.prom'
            readSnapshot={() => chartPrometheusSnapshot(readTraces())}
            readHistory={(selection, format) => {
                const { start, end } = timeRangeBounds(selection)
                const traces = tracesInWindow(readTraces(), start, end)
                if (!traces.length) throw new Error('No plotted readings were found in this time range.')
                return format === 'csv'
                    ? inspectedCsv(traces)
                    : JSON.stringify({
                          from: new Date(start).toISOString(),
                          to: new Date(end).toISOString(),
                          series: traces,
                      })
            }}
        />
    )
}
