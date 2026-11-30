export type ExportPoint = { t: number; value: number | null }
export type ExportTrace = { source: string; key: string; unit: string; points: ExportPoint[] }

// A null row records a visible break without inventing a measurement.
export function markGaps(points: ExportPoint[], cadence: number): ExportPoint[] {
    const marked: ExportPoint[] = []
    for (const point of points) {
        const previous = marked.at(-1)
        if (previous && point.t - previous.t > cadence * 1.8)
            marked.push({ t: Math.round((point.t + previous.t) / 2), value: null })
        marked.push(point)
    }
    return marked
}

function csvText(value: string) {
    // Spreadsheet readers can evaluate formulas even in quoted cells.
    const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value
    return '"' + safe.replaceAll('"', '""') + '"'
}

export function inspectedCsv(traces: ExportTrace[]) {
    const lines = ['timestamp,source,sensor,unit,value']
    for (const trace of traces) {
        const identity = [trace.source, trace.key, trace.unit].map(csvText).join(',')
        for (const point of trace.points)
            lines.push(new Date(point.t).toISOString() + ',' + identity + ',' + (point.value ?? ''))
    }
    return lines.join('\r\n') + '\r\n'
}

export function downloadText(name: string, type: string, text: string) {
    if (window.nodeStatsDesktop?.saveMetricsExport) {
        void window.nodeStatsDesktop
            .saveMetricsExport(name, text)
            .catch(() => window.alert('Could not save metrics export.'))
        return
    }
    const url = URL.createObjectURL(new Blob([text], { type }))
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function downloadCsv(traces: ExportTrace[]) {
    downloadText('nodestats-history.csv', 'text/csv;charset=utf-8', inspectedCsv(traces))
}
