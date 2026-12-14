import type { AlertNoDataBehavior, AlertState } from '@fullstack-starter/shared'

/** Kind of a single evaluation of one rule on one node. `hold` keeps a firing incident inside its hysteresis band. */
export type ObservationKind = 'breached' | 'healthy' | 'hold' | 'unknown'

/** Result of one evaluation. `data` carries structured facts that travel with the event to webhook receivers. */
export type AlertObservation = {
    kind: ObservationKind
    at: number
    value?: number | null
    detail?: string
    data?: Record<string, unknown>
}

export type AlertRuleParams = {
    forDurationMs: number
    maxGapMs: number
    noData: AlertNoDataBehavior
}

export type AlertCause = 'condition' | 'no-data'

/** Durable per rule and node machine state. All instants are epoch milliseconds. */
export type AlertMachineState = {
    state: AlertState
    episode: number
    pendingMs: number
    lastObservedAt: number | null
    lastKind: ObservationKind | null
    lastKnownAt: number | null
    since: number | null
    lastValue: number | null
}

export type AlertEffect = { transition: 'firing' | 'resolved'; episode: number; at: number; cause: AlertCause }

export type AlertAdvance = { state: AlertMachineState; effects: AlertEffect[] }

export const INITIAL_ALERT_STATE: AlertMachineState = {
    state: 'ok',
    episode: 0,
    pendingMs: 0,
    lastObservedAt: null,
    lastKind: null,
    lastKnownAt: null,
    since: null,
    lastValue: null,
}

type EffectiveObservation = { kind: Exclude<ObservationKind, 'unknown'>; cause: AlertCause } | { kind: 'unknown' }

function applyNoDataPolicy(observation: AlertObservation, behavior: AlertNoDataBehavior): EffectiveObservation {
    if (observation.kind !== 'unknown') return { kind: observation.kind, cause: 'condition' }
    switch (behavior) {
        case 'keep':
            return { kind: 'unknown' }
        case 'resolve':
            return { kind: 'healthy', cause: 'no-data' }
        case 'fire':
            return { kind: 'breached', cause: 'no-data' }
        default: {
            const unreachable: never = behavior
            return unreachable
        }
    }
}

function creditedMs(previous: AlertMachineState, at: number, maxGapMs: number): number {
    if (previous.lastObservedAt === null || previous.lastKind !== 'breached') return 0
    const elapsed = at - previous.lastObservedAt
    return elapsed > 0 && elapsed <= maxGapMs ? elapsed : 0
}

function continuityBroken(previous: AlertMachineState, at: number, maxGapMs: number): boolean {
    return previous.lastKnownAt === null || at - previous.lastKnownAt > maxGapMs
}

function recorded(
    previous: AlertMachineState,
    observation: AlertObservation,
    kind: ObservationKind,
    patch: Partial<AlertMachineState>,
): AlertMachineState {
    const known = kind !== 'unknown'
    return {
        ...previous,
        lastObservedAt: observation.at,
        lastKind: kind,
        lastKnownAt: known ? observation.at : previous.lastKnownAt,
        lastValue: known ? (observation.value ?? null) : previous.lastValue,
        ...patch,
    }
}

function applyHealthy(previous: AlertMachineState, observation: AlertObservation, cause: AlertCause): AlertAdvance {
    if (previous.state === 'firing') {
        const state = recorded(previous, observation, 'healthy', {
            state: 'resolved',
            pendingMs: 0,
            since: observation.at,
        })
        return { state, effects: [{ transition: 'resolved', episode: previous.episode, at: observation.at, cause }] }
    }
    if (previous.state === 'pending') {
        return {
            state: recorded(previous, observation, 'healthy', { state: 'ok', pendingMs: 0, since: observation.at }),
            effects: [],
        }
    }
    return { state: recorded(previous, observation, 'healthy', { pendingMs: 0 }), effects: [] }
}

function applyBreached(
    previous: AlertMachineState,
    observation: AlertObservation,
    params: AlertRuleParams,
    cause: AlertCause,
): AlertAdvance {
    if (previous.state === 'firing') return { state: recorded(previous, observation, 'breached', {}), effects: [] }
    const opening = previous.state !== 'pending'
    const retained = opening || continuityBroken(previous, observation.at, params.maxGapMs) ? 0 : previous.pendingMs
    const pendingMs = retained + (opening ? 0 : creditedMs(previous, observation.at, params.maxGapMs))
    const episode = opening ? previous.episode + 1 : previous.episode
    const since = opening ? observation.at : previous.since
    if (pendingMs >= params.forDurationMs) {
        const state = recorded(previous, observation, 'breached', {
            state: 'firing',
            episode,
            pendingMs,
            since: observation.at,
        })
        return { state, effects: [{ transition: 'firing', episode, at: observation.at, cause }] }
    }
    return {
        state: recorded(previous, observation, 'breached', { state: 'pending', episode, pendingMs, since }),
        effects: [],
    }
}

/**
 * Advances one rule and node by a single observation.
 *
 * Only a firing and a resolved transition produce an effect. The pending window accumulates only the time between
 * two consecutive known breached observations, so unknown data never advances it and a gap longer than the allowed
 * maximum restarts it. Observations that are not newer than the last applied one are ignored, which makes repeated
 * evaluation of the same instant idempotent.
 * @param previous State loaded from the durable store.
 * @param observation Result of evaluating the rule at a point in time.
 * @param params Pending duration, allowed gap and no-data behavior of the rule.
 */
export function advanceAlert(
    previous: AlertMachineState,
    observation: AlertObservation,
    params: AlertRuleParams,
): AlertAdvance {
    if (previous.lastObservedAt !== null && observation.at <= previous.lastObservedAt)
        return { state: previous, effects: [] }
    const effective = applyNoDataPolicy(observation, params.noData)
    switch (effective.kind) {
        case 'unknown':
            return { state: recorded(previous, observation, 'unknown', {}), effects: [] }
        case 'healthy':
            return applyHealthy(previous, observation, effective.cause)
        case 'hold':
            return previous.state === 'firing'
                ? { state: recorded(previous, observation, 'hold', {}), effects: [] }
                : applyHealthy(previous, observation, effective.cause)
        case 'breached':
            return applyBreached(previous, observation, params, effective.cause)
        default: {
            const unreachable: never = effective
            return unreachable
        }
    }
}
