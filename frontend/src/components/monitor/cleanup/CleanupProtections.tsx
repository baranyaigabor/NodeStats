'use client'

import { LuPin, LuShieldCheck, LuTrash2 } from 'react-icons/lu'
import { type CleanupProtectedItem, type CleanupProtection } from '@fullstack-starter/shared'
import { patternProtections, protectionRuleLabel } from './cleanup-protections'

/**
 * Shows active pattern protection rules (`imageRepository` and `composeProjectVolume`) so users can remove them
 * in one click, taking effect immediately.
 * @param protections All protections stored for the host.
 * @param busy Whether a protection change is in flight.
 * @param onRemove Called with the protection id to delete.
 */
export default function CleanupProtections({
    protections,
    busy,
    onRemove,
}: {
    protections: readonly CleanupProtection[]
    busy: boolean
    onRemove: (id: string) => void
}) {
    const patterns = patternProtections(protections)
    if (patterns.length === 0) return null
    return (
        <div
            data-testid='cleanup-pattern-protections'
            className='mx-3.5 grid gap-1.5 rounded-lg border border-[#33353e] bg-[#1a1c22] px-3 py-2 text-xs'
        >
            <p className='inline-flex items-center gap-1.5 font-medium text-foreground'>
                <LuPin className='size-3.5 text-primary' aria-hidden='true' />
                <span>Protected patterns</span>
            </p>
            <ul className='flex flex-wrap gap-1.5'>
                {patterns.map((protection) => (
                    <li
                        key={protection.id}
                        data-protection-id={protection.id}
                        className='inline-flex items-center gap-1.5 rounded-full border border-[#33353e] bg-[#15171c] px-2.5 py-0.5 text-foreground'
                    >
                        <span>{protectionRuleLabel(protection)}</span>
                        <button
                            type='button'
                            disabled={busy}
                            aria-label={`Remove pattern ${protectionRuleLabel(protection)}`}
                            onClick={() => onRemove(protection.id)}
                            className='inline-flex items-center text-muted-foreground transition-colors hover:text-rose-300 disabled:opacity-50'
                        >
                            <LuTrash2 className='size-3' aria-hidden='true' />
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    )
}

/**
 * Displays a `409 PROTECTED` refusal with the protected object names and why each was refused.
 * @param title Headline of the refusal.
 * @param items Protected items reported by the server or local desktop shell.
 * @param names Object display names by item id.
 */
export function CleanupProtectedAlert({
    title,
    items,
    names,
}: {
    title: string
    items: readonly CleanupProtectedItem[]
    names: ReadonlyMap<string, string>
}) {
    if (items.length === 0) return null
    return (
        <div
            role='alert'
            data-testid='cleanup-protected-refusal'
            className='grid gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/10 p-2.5 text-xs text-sky-100'
        >
            <p className='inline-flex items-center gap-1.5 font-medium'>
                <LuShieldCheck className='size-3.5 shrink-0' aria-hidden='true' />
                <span>{title}</span>
            </p>
            <ul className='ml-5 list-disc'>
                {items.map((item) => (
                    <li key={item.id}>
                        {names.get(item.id) ?? item.id}: {item.reason}
                    </li>
                ))}
            </ul>
        </div>
    )
}
