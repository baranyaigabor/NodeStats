import type { HostEvent } from './host-events'

export type PrometheusHostLink = { source: string; instance: string; hostId: string; hostName: string }
export type PrometheusChartEvent = { at: number; label: string; color: string }

export function readPrometheusHostLinks(raw: string | null): PrometheusHostLink[] {
    try {
        const value: unknown = JSON.parse(raw ?? '[]')
        if (!Array.isArray(value)) return []
        return value
            .slice(0, 100)
            .filter(
                (link): link is PrometheusHostLink =>
                    link &&
                    typeof link.source === 'string' &&
                    link.source.length <= 8192 &&
                    typeof link.instance === 'string' &&
                    link.instance.length > 0 &&
                    link.instance.length <= 256 &&
                    typeof link.hostId === 'string' &&
                    link.hostId.length > 0 &&
                    link.hostId.length <= 120 &&
                    typeof link.hostName === 'string' &&
                    link.hostName.length <= 140,
            )
    } catch {
        return []
    }
}

export function linkedHostEvents(
    links: readonly PrometheusHostLink[],
    source: string,
    instance: string,
    read: (hostId: string) => readonly HostEvent[],
    bounds: { start: number; end: number },
): PrometheusChartEvent[] {
    const hosts = new Map(
        links
            .filter((link) => link.source === source && (!instance || link.instance === instance))
            .map(({ hostId, hostName }) => [hostId, hostName]),
    )
    const events = [...hosts].flatMap(([hostId, hostName]) =>
        read(hostId)
            .filter(({ at }) => at >= bounds.start && at <= bounds.end)
            .map(({ at, message, kind }) => ({
                at,
                label: hostName + ' · ' + message,
                color: kind === 'gap' ? 'var(--muted-foreground)' : 'var(--primary)',
            })),
    )
    return events.sort((a, b) => a.at - b.at).slice(-200)
}
