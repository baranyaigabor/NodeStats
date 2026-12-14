import type { AlertSettings, AlertSettingsInput } from '@fullstack-starter/shared'

/** One alert preference the server evaluator understands. */
export type PreferenceValue = boolean | number | string

/** Alert preferences by name. */
export type PreferenceValues = Record<string, PreferenceValue>

/** How the uploader talks to the account alert settings. */
export type PreferenceGateway = {
    /** The settings as last read or saved, if they were read at all. */
    current: () => AlertSettings | undefined
    /** Saves a partial update and publishes the answer. */
    save: (input: AlertSettingsInput) => Promise<AlertSettings>
    /** Reads the settings again and publishes them. */
    read: () => Promise<unknown>
    /** Tells whether a failed save was refused because the settings changed since they were read. */
    isConflict: (error: unknown) => boolean
}

/** Sends the preferences the user changed to the account, one request at a time. */
export type PreferenceUploader = {
    /** Remembers changed preferences; a later value of the same preference replaces an earlier one. */
    add: (changes: PreferenceValues) => void
    /** Drops everything that has not been saved yet. */
    clear: () => void
    /** Whether something waits to be saved. */
    hasPending: () => boolean
    /** Saves what waits, after any save that is still running. Resolves to whether nothing is left unsaved. */
    flush: () => Promise<boolean>
}

/** How often a refused save is read and tried again before the changes stay pending. */
export const PREFERENCE_CONFLICT_ATTEMPTS = 4

/**
 * The preferences whose value differs between two snapshots, including preferences that appear for the first time.
 * @param previous Snapshot before the change.
 * @param next Snapshot after the change.
 */
export function changedPreferences(previous: PreferenceValues, next: PreferenceValues): PreferenceValues {
    return Object.fromEntries(Object.entries(next).filter(([name, value]) => previous[name] !== value))
}

/**
 * Creates the uploader of one account. Each save carries only the preferences that changed and the revision it was
 * built on, so a device that never touched a preference cannot overwrite what another device saved. A save the server
 * refuses because the revision moved on is read again and repeated with the new revision, and saves never overlap, so
 * quick successive changes arrive in the order they were made.
 * @param gateway Access to the account alert settings.
 * @param attempts How often a refused save is repeated.
 */
export function createPreferenceUploader(
    gateway: PreferenceGateway,
    attempts = PREFERENCE_CONFLICT_ATTEMPTS,
): PreferenceUploader {
    let pending: PreferenceValues = {}
    let generation = 0
    let running: Promise<unknown> = Promise.resolve()

    async function send(changes: PreferenceValues) {
        for (let attempt = 0; attempt < attempts; attempt++) {
            const revision = gateway.current()?.revision
            if (revision === undefined) {
                await gateway.read()
                continue
            }
            try {
                await gateway.save({ preferences: changes, revision })
                return
            } catch (error) {
                if (!gateway.isConflict(error)) throw error
                await gateway.read()
            }
        }
        throw new Error('The alert settings kept changing while the preferences were saved.')
    }

    async function drain() {
        const changes = pending
        if (Object.keys(changes).length === 0) return
        pending = {}
        const started = generation
        try {
            await send(changes)
        } catch {
            if (started === generation) pending = { ...changes, ...pending }
        }
    }

    return {
        add(changes) {
            pending = { ...pending, ...changes }
        },
        clear() {
            generation += 1
            pending = {}
        },
        hasPending: () => Object.keys(pending).length > 0,
        async flush() {
            running = running.then(drain)
            await running
            return Object.keys(pending).length === 0
        },
    }
}
