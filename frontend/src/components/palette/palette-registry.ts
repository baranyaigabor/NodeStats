import type { PaletteEntry, PaletteProvider } from './palette-types'

/** Upper bound of the merged catalog. Entries beyond it are dropped instead of growing without limit. */
export const MAX_CATALOG_ENTRIES = 20_000
/** Number of recent entries remembered per account. */
export const MAX_RECENT_ENTRIES = 20

const NO_RECENT_IDS: readonly string[] = []

/**
 * Account scoped store of palette providers and recent entries.
 *
 * Every provider carries the account its entries were built for, and every read names the account of
 * the current session. Entries of any other account are therefore invisible even before they are
 * pruned, so an account switch or a logout can never expose the previous catalog or recent list.
 * The store is a plain observable: `subscribe` plus snapshot readers that return the same array
 * until something changes, so React can read it with `useSyncExternalStore`.
 */
export class PaletteRegistry {
    private readonly providers = new Map<string, PaletteProvider>()
    private readonly recents = new Map<string | null, readonly string[]>()
    private readonly listeners = new Set<() => void>()
    private providerRevision = 0
    private catalog: { revision: number; account: string | null; entries: readonly PaletteEntry[] } | null = null

    /**
     * Adds or replaces the provider with the same id.
     * @param provider Provider snapshot.
     * @returns Function that removes this exact snapshot again.
     */
    register(provider: PaletteProvider): () => void {
        this.providers.set(provider.id, provider)
        this.publishProviderChange()
        return () => {
            if (this.providers.get(provider.id) !== provider) return
            this.providers.delete(provider.id)
            this.publishProviderChange()
        }
    }

    /**
     * Drops every provider and recent list that belongs to another account.
     * @param account Account of the current session, or `null` when nobody is signed in.
     */
    retainAccount(account: string | null): void {
        let providersChanged = false
        let recentsChanged = false
        for (const [id, provider] of this.providers) {
            if (provider.account === account) continue
            this.providers.delete(id)
            providersChanged = true
        }
        for (const owner of this.recents.keys()) {
            if (owner === account) continue
            this.recents.delete(owner)
            recentsChanged = true
        }
        if (providersChanged) this.publishProviderChange()
        else if (recentsChanged) this.publish()
    }

    /**
     * Merges the entries of every provider registered for the account. The first entry with an id wins.
     * @param account Account of the current session, or `null` when nobody is signed in.
     * @returns Entries in provider registration order, at most {@link MAX_CATALOG_ENTRIES}. The same array
     * is returned until the registry changes, which makes the result safe for `useSyncExternalStore`.
     */
    entriesFor(account: string | null): readonly PaletteEntry[] {
        if (this.catalog?.revision === this.providerRevision && this.catalog.account === account) {
            return this.catalog.entries
        }
        const entries = this.mergeEntries(account)
        this.catalog = { revision: this.providerRevision, account, entries }
        return entries
    }

    /**
     * Remembers an entry as the most recent one of the account.
     * @param account Account of the current session.
     * @param entryId Id of the entry that was run.
     */
    recordRecent(account: string | null, entryId: string): void {
        const previous = this.recents.get(account) ?? []
        this.recents.set(account, [entryId, ...previous.filter((id) => id !== entryId)].slice(0, MAX_RECENT_ENTRIES))
        this.publish()
    }

    /**
     * Reads the recent entry ids of the account.
     * @param account Account of the current session.
     * @returns Entry ids, most recent first. The same array is returned until the recent list changes.
     */
    recentIdsFor(account: string | null): readonly string[] {
        return this.recents.get(account) ?? NO_RECENT_IDS
    }

    /**
     * Subscribes to catalog and recent changes.
     * @param listener Called after every change.
     * @returns Function that removes the listener.
     */
    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    private mergeEntries(account: string | null): readonly PaletteEntry[] {
        const merged = new Map<string, PaletteEntry>()
        for (const provider of this.providers.values()) {
            if (provider.account !== account) continue
            for (const entry of provider.entries) {
                if (merged.size >= MAX_CATALOG_ENTRIES) return [...merged.values()]
                if (!merged.has(entry.id)) merged.set(entry.id, entry)
            }
        }
        return [...merged.values()]
    }

    private publishProviderChange(): void {
        this.providerRevision++
        this.publish()
    }

    private publish(): void {
        for (const listener of this.listeners) listener()
    }
}
