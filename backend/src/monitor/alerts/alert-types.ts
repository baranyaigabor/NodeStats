import type { PoolClient } from 'pg'
import type { AlertState, AlertMuteScope } from '@fullstack-starter/shared'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import type { AlertMachineState, AlertObservation, AlertRuleParams } from './state-machine.js'

export type AlertClient = Pick<PoolClient, 'query'>

/** Sentinel node key of incidents that belong to the account and not to a node. */
export const ACCOUNT_NODE_KEY = '-'

/** One rule evaluated for one node, or for the account when `nodeId` is null. */
export type AlertTarget = {
    rule: string
    nodeId: string | null
    nodeName: string
    ruleName?: string | null
    params: AlertRuleParams
    observe: (previous: AlertState, now: number) => AlertObservation
}

/** Durable state row together with the delivery bookkeeping of the incident. */
export type StoredAlertState = {
    machine: AlertMachineState
    announcedEpisode: number
    lastNotifiedAt: number | null
    snoozedUntil: number | null
    detail: string | null
}

export type AlertRecipient = {
    channel: string
    fingerprint: string
    excludedNodeIds: ReadonlySet<string>
}

export type AlertContext = {
    preferences: AlertPreferences
    timeZone: string
    mutes: { scope: AlertMuteScope; mutedUntil: number }[]
    recipients: AlertRecipient[]
}

export type AlertEventRecord = {
    id: string
    userId: string
    nodeId: string | null
    nodeName: string
    rule: string
    episode: number
    transition: 'firing' | 'resolved' | 'reminder'
    reason: 'condition' | 'no-data' | 'snooze-expired'
    idempotencyKey: string
    occurredAt: number
    title: string
    body: string
    suppressedReason: string | null
    data?: Record<string, unknown>
}
