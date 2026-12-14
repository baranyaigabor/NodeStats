import { alertMuteApplies, type AlertMuteScope } from '@fullstack-starter/shared'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { clockIn, parseInZone } from './time-zone.js'

export type DeliveryTransition = 'firing' | 'resolved' | 'reminder'

export type SuppressionReason =
    'snoozed' | 'quiet-hours' | 'maintenance' | 'cooldown' | 'recovery-disabled' | 'not-announced'

export type ActiveMute = { scope: AlertMuteScope; mutedUntil: number }

export type DeliveryDecisionInput = {
    transition: DeliveryTransition
    now: number
    announced: boolean
    lastNotifiedAt: number | null
    preferences: AlertPreferences
    timeZone: string
    mutes: readonly ActiveMute[]
    target: { nodeId: string | null; rule: string }
}

/** Outcome of the delivery decision. `snoozedUntil` is set only when an explicit snooze caused the suppression. */
export type DeliveryDecision =
    { deliver: true } | { deliver: false; reason: SuppressionReason; snoozedUntil: number | null }

const MILLISECONDS_PER_MINUTE = 60_000

function inQuietHours(preferences: AlertPreferences, now: number, timeZone: string): boolean {
    const { quietStart, quietEnd } = preferences
    if (!quietStart || !quietEnd || quietStart === quietEnd) return false
    const clock = clockIn(now, timeZone)
    return quietStart < quietEnd ? clock >= quietStart && clock < quietEnd : clock >= quietStart || clock < quietEnd
}

function inMaintenance(preferences: AlertPreferences, now: number, timeZone: string): boolean {
    const start = parseInZone(preferences.maintenanceStart, timeZone)
    const end = parseInZone(preferences.maintenanceEnd, timeZone)
    return start <= now && now < end
}

function latestSnooze(input: DeliveryDecisionInput): number | null {
    const applicable = input.mutes.filter((mute) => alertMuteApplies(mute, input.target, input.now))
    return applicable.length ? Math.max(...applicable.map((mute) => mute.mutedUntil)) : null
}

function suppressed(reason: SuppressionReason, snoozedUntil: number | null = null): DeliveryDecision {
    return { deliver: false, reason, snoozedUntil }
}

function withinCooldown(input: DeliveryDecisionInput): boolean {
    const cooldownMs = input.preferences.cooldownMinutes * MILLISECONDS_PER_MINUTE
    return input.lastNotifiedAt !== null && cooldownMs > 0 && input.now - input.lastNotifiedAt < cooldownMs
}

/**
 * Decides whether a transition is delivered to external channels. The incident state is recorded either way.
 *
 * An explicit snooze wins over quiet hours so the reminder logic can track it. A recovery is delivered only when the
 * firing notification of the same incident was delivered and the account asked for recovery notifications.
 * @param input Transition, recipient preferences, active mutes and the delivery history of the incident.
 */
export function decideDelivery(input: DeliveryDecisionInput): DeliveryDecision {
    if (input.transition === 'resolved') {
        if (!input.announced) return suppressed('not-announced')
        if (!input.preferences.recovery) return suppressed('recovery-disabled')
    }
    const snoozedUntil = latestSnooze(input)
    if (snoozedUntil !== null) return suppressed('snoozed', snoozedUntil)
    if (inMaintenance(input.preferences, input.now, input.timeZone)) return suppressed('maintenance')
    if (inQuietHours(input.preferences, input.now, input.timeZone)) return suppressed('quiet-hours')
    if (input.transition === 'firing' && withinCooldown(input)) return suppressed('cooldown')
    return { deliver: true }
}
