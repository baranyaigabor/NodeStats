'use client'

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { workspaceHref } from '@/lib/auth-redirect'
import { isDesktop } from '@/lib/native/platform'
import CommandPalette from './CommandPalette'
import { buildAppViewEntries } from './palette-catalog'
import { PaletteRegistry } from './palette-registry'
import type { PaletteProvider } from './palette-types'

const PaletteRegistryContext = createContext<PaletteRegistry | null>(null)

const SIGNED_OUT_KEY = 'signed-out'
const APP_VIEWS_PROVIDER_ID = 'app-views'

function AppViewsProvider({ account }: { account: string | null }) {
    const router = useRouter()
    const provider = useMemo<PaletteProvider>(
        () => ({
            id: APP_VIEWS_PROVIDER_ID,
            account,
            entries: buildAppViewEntries({
                signedIn: account !== null,
                desktop: isDesktop,
                workspaceHref: workspaceHref(account),
                navigate: (href) => router.push(href),
            }),
        }),
        [account, router],
    )
    usePaletteProvider(provider)
    return null
}

/**
 * Mounts the command palette for a signed-in shell. It owns the account scoped registry, listens for
 * Command+K or Control+K and offers the application pages. Screens add their own entries with
 * {@link usePaletteProvider}.
 *
 * The palette surface is keyed by the account, so an account switch or a logout closes it and drops its
 * state, and the registry prunes the catalog and the recent entries of the previous account.
 * @param props.account Id of the signed-in account, or `null` for a signed-out local desktop session.
 * @param props.children Application content that may register providers.
 */
export function PaletteRoot({ account, children }: { account: string | null; children: ReactNode }) {
    const [registry] = useState(() => new PaletteRegistry())
    useEffect(() => {
        registry.retainAccount(account)
    }, [registry, account])
    return (
        <PaletteRegistryContext.Provider value={registry}>
            <AppViewsProvider account={account} />
            {children}
            <CommandPalette key={account ?? SIGNED_OUT_KEY} account={account} registry={registry} />
        </PaletteRegistryContext.Provider>
    )
}

/**
 * Registers a provider for the lifetime of the calling component. Pass a memoized provider: a new object
 * replaces the previous snapshot. Passing `null` registers nothing.
 * @param provider Provider snapshot, memoized by the caller.
 */
export function usePaletteProvider(provider: PaletteProvider | null): void {
    const registry = useContext(PaletteRegistryContext)
    useEffect(() => {
        if (!registry || !provider) return
        return registry.register(provider)
    }, [registry, provider])
}
