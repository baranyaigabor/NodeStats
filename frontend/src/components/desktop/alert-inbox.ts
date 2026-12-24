import { useMemo, useSyncExternalStore } from 'react'
import {
    alertMuted,
    createAlertMonitor,
    type AlertNode,
    type AlertTransition,
    type AlertPreferences,
} from '@fullstack-starter/shared/workspace-panel'

/** An alert transition that may carry the event `data`, such as `data.evidence` for firing host alerts. */
export type InboxAlert = AlertTransition & { data?: Record<string, unknown> }

export type Incident = InboxAlert & {
    opened: number
    resolved?: number
    acknowledged?: number
    notified?: number
    resolution?: string
    recoveryTitle?: string
    recoveryNotified?: number
    recoveryAcknowledged?: number
}

type InboxNotification = InboxAlert & { opened: number }
type InboxTarget = Pick<InboxNotification, 'id' | 'rule' | 'opened' | 'status'>
const incidentKey = ({ id, rule, opened }: Omit<InboxTarget, 'status'>) => JSON.stringify([id, rule, opened])
const keyFor = (user?: string) => 'nodestats:alerts:v1:' + JSON.stringify(user ?? null)
const changed = 'nodestats:alert-inbox'
const memory = new Map<string, string>()
function read(key: string) {
    const pending = memory.get(key)
    if (pending !== undefined) return pending
    try {
        return localStorage.getItem(key) ?? ''
    } catch {
        return memory.get(key) ?? ''
    }
}
function incidents(raw: string): Incident[] {
    try {
        const records = JSON.parse(raw)
        return Array.isArray(records)
            ? records
                  .filter(
                      (r) =>
                          typeof r?.id === 'string' &&
                          typeof r.rule === 'string' &&
                          Number.isFinite(r.opened) &&
                          (r.status === 'firing' || r.status === 'resolved'),
                  )
                  .slice(-250)
                  .map((record: Incident) => {
                      if (
                          record.recoveryTitle &&
                          record.recoveryNotified === undefined &&
                          record.resolved !== undefined
                      )
                          return {
                              ...record,
                              recoveryNotified: record.resolved,
                              recoveryAcknowledged: record.acknowledged,
                              acknowledged: record.acknowledged ?? record.resolved,
                          }
                      return record
                  })
            : []
    } catch {
        return []
    }
}
function save(key: string, records: Incident[]) {
    const firing = records.filter((r) => r.status === 'firing').slice(-250)
    const closedSlots = 250 - firing.length
    const retained = closedSlots
        ? [...firing, ...records.filter((r) => r.status === 'resolved').slice(-closedSlots)]
        : firing
    const raw = JSON.stringify(retained.sort((a, b) => a.opened - b.opened))
    try {
        localStorage.setItem(key, raw)
        memory.delete(key)
    } catch {
        memory.set(key, raw)
        if (memory.size > 4) memory.delete(memory.keys().next().value!)
    }
    window.dispatchEvent(new Event(changed))
}
function subscribe(change: () => void) {
    window.addEventListener(changed, change)
    window.addEventListener('storage', change)
    return () => {
        window.removeEventListener(changed, change)
        window.removeEventListener('storage', change)
    }
}
const noSubscription = () => () => {}
const emptyInbox = () => ''

export function useAlertInbox(user?: string, enabled = true) {
    const raw = useSyncExternalStore(
        enabled ? subscribe : noSubscription,
        enabled ? () => read(keyFor(user)) : emptyInbox,
        emptyInbox,
    )
    return useMemo(() => incidents(raw), [raw])
}
export function visibleNotifications(records: Incident[]): InboxNotification[] {
    const notifications: InboxNotification[] = []
    for (const record of records) {
        const { id, name, rule, opened, title, body } = record
        const source = { id, name, rule, opened }
        if (typeof record.notified === 'number' && record.acknowledged === undefined)
            notifications.push({
                ...source,
                title,
                body,
                at: record.notified,
                status: 'firing',
                ...(record.data && { data: record.data }),
            })
        if (typeof record.recoveryNotified === 'number' && record.recoveryAcknowledged === undefined)
            notifications.push({
                ...source,
                title: record.recoveryTitle ?? title,
                body: record.resolution ?? body,
                at: record.recoveryNotified,
                status: 'resolved',
            })
    }
    return notifications.sort((a, b) => b.at - a.at)
}
export function firingRules(user: string | undefined, host: string) {
    return new Set(
        incidents(read(keyFor(user)))
            .filter((r) => r.id === host && r.status === 'firing')
            .map((r) => r.rule),
    )
}
async function edit<T>(user: string | undefined, mutate: (key: string, records: Incident[]) => T) {
    const key = keyFor(user)
    const apply = () => mutate(key, incidents(read(key)))
    return navigator.locks ? navigator.locks.request(key, apply) : apply()
}
export function acknowledgeAll(user: string | undefined, targets: readonly InboxTarget[]) {
    return edit(user, (key, records) => {
        const byIncident = new Map(records.map((record) => [incidentKey(record), record]))
        const at = Date.now()
        let updated = false
        for (const target of targets) {
            const record = byIncident.get(incidentKey(target))
            const recovery = target.status === 'resolved'
            const notified = recovery ? 'recoveryNotified' : 'notified'
            const field = recovery ? 'recoveryAcknowledged' : 'acknowledged'
            if (record?.[notified] !== undefined && record[field] === undefined) {
                record[field] = at
                updated = true
            }
        }
        if (updated) save(key, records)
    })
}

export function acknowledge(user: string | undefined, target: InboxTarget) {
    return acknowledgeAll(user, [target])
}
export function applyTransitions(records: Incident[], events: InboxAlert[], rules: AlertPreferences) {
    const notifications: InboxAlert[] = []
    let updated = false
    for (const event of events) {
        const last = [...records].reverse().find((r) => r.id === event.id && r.rule === event.rule)
        if (last && (event.at < (last.resolved ?? last.opened) || last.status === event.status)) continue
        if (event.status === 'resolved' && !last) continue
        const lastNotification = [...records]
            .reverse()
            .find((r) => r.id === event.id && r.rule === event.rule && r.notified !== undefined)?.notified
        const send =
            !alertMuted(rules, event.at, event) &&
            (event.status === 'resolved'
                ? rules.recovery && last?.notified !== undefined && event.title !== 'Alert rule disabled'
                : lastNotification === undefined || event.at - lastNotification >= rules.cooldownMinutes * 60_000)
        if (event.status === 'resolved' && last) {
            last.status = 'resolved'
            last.resolved = event.at
            last.resolution = event.body
            if (send) {
                last.recoveryTitle = event.title
                last.recoveryNotified = event.at
            }
        } else {
            records.push({ ...event, opened: event.at, notified: send ? event.at : undefined })
        }
        if (send) notifications.push(event)
        updated = true
    }
    return { notifications, updated }
}
export function recordAlerts(user: string | undefined, events: InboxAlert[], rules: AlertPreferences) {
    return edit(user, (key, records) => {
        const { notifications, updated } = applyTransitions(records, events, rules)
        if (updated) save(key, records)
        return notifications
    })
}

type Reading = { at: number; node: AlertNode | null }
const history = new Map<string, Reading[]>()
let historyScope: string | undefined
export function observeForPreview(user: string | undefined, nodes: AlertNode[], at: number, failed = false) {
    if (user !== historyScope) {
        history.clear()
        historyScope = user
    }
    for (const node of nodes.slice(0, 64)) {
        const list = history.get(node.id) ?? []
        const last = list.at(-1)
        if (
            last &&
            (failed ? last.node === null : last.node && last.node.status === node.status && at - last.at < 1000)
        )
            continue
        list.push({
            at,
            node: failed
                ? null
                : {
                      id: node.id,
                      name: node.name,
                      status: node.status,
                      values: node.values,
                      sampleAt: node.sampleAt,
                      refreshIntervalMs: node.refreshIntervalMs,
                      readings: node.readings,
                      health: node.health,
                  },
        })
        if (list.length > 300) list.shift()
        history.set(node.id, list)
        if (history.size > 64) history.delete(history.keys().next().value!)
    }
}
export function previewRules(user: string | undefined, rules: AlertPreferences, host: string) {
    const readings = user === historyScope ? (history.get(host) ?? []) : []
    const evaluate = createAlertMonitor()
    const events = readings.flatMap(({ at, node }) =>
        evaluate(
            {
                signedIn: !!user,
                account: user,
                phase: node ? 'ready' : 'error',
                nodes: node ? [node] : [],
                alerts: rules,
            },
            at,
        ),
    )
    const available = new Set<string>()
    for (const { node } of readings)
        if (node) {
            if (node.status !== 'Paired') available.add('Host status')
            for (const [key, label] of [
                ['cpu', 'CPU'],
                ['gpu', 'GPU'],
                ['memory', 'RAM'],
            ] as const)
                if (Number.isFinite(node.values[key])) available.add(label)
            if (node.readings?.storage?.unit === '%' && Number.isFinite(node.readings.storage.value))
                available.add('Disk')
            for (const [direction, label] of [
                ['upload', 'Upload'],
                ['download', 'Download'],
            ] as const) {
                const reading = node.readings?.[direction]
                if (reading?.unit === 'B/s' && Number.isFinite(reading.value)) available.add(label)
            }
        }
    return {
        available: [...available],
        count: readings.filter((r) => r.node).length,
        start: readings.at(0)?.at,
        end: readings.at(-1)?.at,
        events,
    }
}
