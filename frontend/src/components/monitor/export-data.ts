import type { PresentedEvent } from './event-presentation'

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

export function eventsCsv(events: readonly PresentedEvent[]) {
    const lines = ['id,host,type,severity,status,start_utc,end_utc,source,resource,title,message']
    for (const event of events) {
        lines.push(
            [
                event.id,
                event.host,
                event.type,
                event.severity,
                event.status,
                new Date(event.start).toISOString(),
                event.end === null || event.status === 'instant' ? '' : new Date(event.end).toISOString(),
                event.source,
                event.resource,
                event.title,
                event.message,
            ]
                .map(csvText)
                .join(','),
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
function downloadBlob(name: string, blob: Blob) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function saveText(name: string, type: string, text: string) {
    if (window.nodeStatsDesktop?.saveMetricsExport) {
        return (await window.nodeStatsDesktop.saveMetricsExport(name, text)) !== false
    }
    downloadBlob(name, new Blob([text], { type }))
    return true
}

/**
 * Saves a binary file, such as a snapshot archive. The desktop app writes snapshot archives through its native
 * save dialog; the web app starts a browser download.
 * @param name File name offered to the person.
 * @param type MIME type of the file.
 * @param data File content.
 * @returns `false` when the person cancels the native save dialog, otherwise `true`.
 */
export async function saveBinary(name: string, type: string, data: Uint8Array<ArrayBuffer>) {
    if (window.nodeStatsDesktop?.saveSnapshotArchive) {
        return (await window.nodeStatsDesktop.saveSnapshotArchive(name, data)) !== false
    }
    downloadBlob(name, new Blob([data], { type }))
    return true
}

export function tracesInWindow(traces: ExportTrace[], start: number, end: number) {
    return traces.flatMap((trace) => {
        const points = trace.points.filter(({ t }) => t >= start && t <= end)
        return points.some(({ value }) => value !== null) ? [{ ...trace, points }] : []
    })
}

export function chartPrometheusSnapshot(traces: ExportTrace[]) {
    const escape = (label: string) => label.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"')
    const lines = traces.flatMap(({ key, unit, points }) => {
        const point = points.reduce<ExportPoint | undefined>(
            (latest, point) =>
                Number.isFinite(point.t) &&
                point.value !== null &&
                Number.isFinite(point.value) &&
                (!latest || point.t > latest.t)
                    ? point
                    : latest,
            undefined,
        )
        return point
            ? [
                  'nodestats_chart_value{series="' +
                      escape(key) +
                      '",unit="' +
                      escape(unit) +
                      '"} ' +
                      point.value +
                      ' ' +
                      Math.round(point.t),
              ]
            : []
    })
    return lines.length ? ['# TYPE nodestats_chart_value gauge', ...lines, ''].join('\n') : ''
}
