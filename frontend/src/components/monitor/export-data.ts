export type ExportPoint = { t: number; value: number | null; peak?: number | null }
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
    const includePeak = traces.some((trace) => trace.points.some((point) => point.peak !== undefined))
    const lines = ['timestamp,source,sensor,unit,value' + (includePeak ? ',peak' : '')]
    for (const trace of traces) {
        const identity = [trace.source, trace.key, trace.unit].map(csvText).join(',')
        for (const point of trace.points)
            lines.push(
                new Date(point.t).toISOString() +
                    ',' +
                    identity +
                    ',' +
                    (point.value ?? '') +
                    (includePeak ? ',' + (point.peak ?? '') : ''),
            )
    }
    return lines.join('\r\n') + '\r\n'
}

type ExportSensor = { key: string; unit: string }
export function timelineCsvTraces(
    source: string,
    primary: ExportSensor,
    related: ExportSensor[],
    rows: (ExportPoint & { values: Record<string, number> })[],
    showPeak: boolean,
): ExportTrace[] {
    return [primary, ...related].map(({ key, unit }) => ({
        source,
        key,
        unit,
        points: rows.map((row) => ({
            t: row.t,
            value: key === primary.key ? row.value : (row.values[key] ?? null),
            ...(showPeak && key === primary.key ? { peak: row.peak ?? null } : {}),
        })),
    }))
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
