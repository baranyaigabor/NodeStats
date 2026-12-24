import type { AlertEvidence, AlertEvidenceProcess } from '@fullstack-starter/shared'
import { openTaskManagerWindow, buildTaskManagerUrl } from '@/lib/task-manager-window'
import { formatBytes, formatDuration } from './operation-format'

/** Half-width of the host timeline window shown around an alert, in milliseconds. */
export const ALERT_TIMELINE_WINDOW_MS = 15 * 60_000

/** Node the evidence belongs to. */
export type EvidenceNode = { id: string; name: string }

/** Control characters, bidirectional controls and zero-width characters that could change the layout. */
const unsafeCharacters = /[\p{Cc}\p{Cf}]/gu

/**
 * Turns untrusted text (process names, change summaries) into plain text: control and invisible format characters
 * become spaces, whitespace runs collapse, and the result is cut to `max` characters. It is rendered as text only,
 * so markup and Markdown are shown as typed.
 */
export function plainText(value: string, max: number): string {
    const clean = value.replace(unsafeCharacters, ' ').replace(/\s+/g, ' ').trim()
    return clean.length > max ? clean.slice(0, Math.max(0, max - 1)) + '…' : clean
}

/** Formats a process value for the resource the rule watches, with the instance count when there is more than one. */
export function processMetricText(process: AlertEvidenceProcess, resource: AlertEvidence['resource']): string {
    const value =
        resource === 'cpu'
            ? `${Math.round(process.cpuPercent * 10) / 10}% CPU`
            : resource === 'memory'
              ? `${formatBytes(process.memoryBytes)} memory`
              : resource === 'disk'
                ? `${formatBytes(process.diskBytes)} disk`
                : `${formatBytes(process.networkBytes)} network`
    return process.instances && process.instances > 1 ? `${value} · ${process.instances} instances` : value
}

/** Sentence for a node that went offline: how old the last known process data was. */
export function offlineAgeText(staleAgeSeconds: number): string {
    return `Last known ${formatDuration(staleAgeSeconds * 1000)} before going offline`
}

/** How long before the alert a change happened, such as `6 min before`. */
export function beforeAlertText(changeAtMs: number, alertAtMs: number): string {
    const seconds = Math.max(0, Math.round((alertAtMs - changeAtMs) / 1000))
    return seconds < 60 ? 'Less than a minute before' : `${formatDuration(seconds * 1000)} before`
}

/** Task Manager target for a node. The platform is left out because the Task Manager finds it itself. */
function taskManagerNode(node: EvidenceNode) {
    return { id: node.id, name: node.name, platform: '', osVersion: null, arch: null, refreshIntervalMs: null }
}

/** Address of the Task Manager History tab at the alert time. This is the same address the timeline opens. */
export function alertHistoryHref(node: EvidenceNode, local: boolean, alertAtMs: number): string {
    return buildTaskManagerUrl(taskManagerNode(node), local, {
        tab: 'history',
        at: new Date(alertAtMs).toISOString(),
    })
}

/** Opens the Task Manager History tab at the alert time, as the timeline does for a sample. */
export function openAlertHistory(node: EvidenceNode, local: boolean, alertAtMs: number) {
    openTaskManagerWindow(taskManagerNode(node), local, {
        tab: 'history',
        at: new Date(alertAtMs).toISOString(),
    })
}

/**
 * Query string of the host timeline for the window around an alert: the events view with a range of fifteen minutes
 * before and after the alert. The end does not go past the current time.
 */
export function alertTimelineQuery(nodeId: string, alertAtMs: number, nowMs: number): string {
    const end = Math.min(alertAtMs + ALERT_TIMELINE_WINDOW_MS, Math.max(nowMs, alertAtMs))
    return new URLSearchParams({
        node: nodeId,
        view: 'events',
        from: new Date(alertAtMs - ALERT_TIMELINE_WINDOW_MS).toISOString(),
        to: new Date(end).toISOString(),
    }).toString()
}
