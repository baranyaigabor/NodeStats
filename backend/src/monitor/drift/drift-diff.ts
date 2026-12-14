import type { DriftChange } from '@fullstack-starter/shared'
import { isRemovable, itemPrefix, parseFactKey, type FactMap, type FactSnapshot } from './drift-facts.js'

/** What the server remembers of one scope between two snapshots. */
export type BaselineState = {
    facts: FactMap
    complete: boolean
}

/** One difference between the baseline and a snapshot. */
export type FactChange = {
    key: string
    change: DriftChange
    oldValue: string | null
    newValue: string | null
}

/** The next baseline and what changed to get there. */
export type DriftStep = {
    baseline: BaselineState
    changes: FactChange[]
}

function newItem(key: string, value: string, baseline: BaselineState): FactChange | null {
    return baseline.complete && isRemovable(key) ? { key, change: 'added', oldValue: null, newValue: value } : null
}

function appeared(snapshot: FactSnapshot, baseline: BaselineState): FactChange[] {
    return Object.entries(snapshot.facts).flatMap(([key, value]) => {
        const known = baseline.facts[key]
        if (known === undefined) return newItem(key, value, baseline) ?? []
        return known === value ? [] : [{ key, change: 'changed' as const, oldValue: known, newValue: value }]
    })
}

function disappeared(snapshot: FactSnapshot, baseline: BaselineState): FactChange[] {
    if (!snapshot.complete) return []
    return Object.entries(baseline.facts).flatMap(([key, value]) => {
        const category = parseFactKey(key)?.category
        const absent = snapshot.facts[key] === undefined
        const covered = category !== undefined && snapshot.authoritative.has(category)
        return absent && covered && isRemovable(key)
            ? [{ key, change: 'removed' as const, oldValue: value, newValue: null }]
            : []
    })
}

function withoutRemoved(facts: FactMap, removed: readonly FactChange[]): FactMap {
    const prefixes = removed.map((change) => itemPrefix(change.key))
    return Object.fromEntries(Object.entries(facts).filter(([key]) => !prefixes.includes(itemPrefix(key))))
}

/**
 * Compares a snapshot with the baseline of its scope.
 *
 * The first snapshot is the baseline and produces no change. A value that differs is a change. A new item is an
 * addition only once a complete snapshot established the baseline, because before that it may just be the part of the
 * inventory that was not collected yet. A new scalar or digest is knowledge and never an event. An item is removed only
 * when a complete snapshot of its collection lacks it. A partial snapshot never removes anything, and an old value that
 * the snapshot does not mention stays in the baseline. Repeating or reordering a snapshot produces no change.
 *
 * @param baseline The state after the previous snapshot, or null before the first one.
 * @param snapshot The canonical snapshot.
 */
export function stepDrift(baseline: BaselineState | null, snapshot: FactSnapshot): DriftStep {
    if (baseline === null) return { baseline: { facts: snapshot.facts, complete: snapshot.complete }, changes: [] }
    const removed = disappeared(snapshot, baseline)
    const changes = [...appeared(snapshot, baseline), ...removed].sort((left, right) =>
        left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
    )
    const facts = { ...withoutRemoved(baseline.facts, removed), ...snapshot.facts }
    return { baseline: { facts, complete: baseline.complete || snapshot.complete }, changes }
}
