'use client'

import { LuPin, LuX } from 'react-icons/lu'
import { type CleanupPinSuggestion, type CleanupProtectionInput } from '@fullstack-starter/shared'
import { protectionRuleLabel } from './cleanup-protections'

/** Human-readable prompt for a pin suggestion surfaced after repeated unticks. */
export function suggestionPromptText(
    suggestion: Pick<CleanupPinSuggestion, 'kind' | 'value' | 'label' | 'untickCount'>,
): string {
    const name = suggestion.label?.trim() || protectionRuleLabel(suggestion)
    const times = suggestion.untickCount === 1 ? '1 time' : `${suggestion.untickCount} times`
    return `You unticked ${name} ${times} — Keep it?`
}

/**
 * Displays "Your choices" pin suggestions for objects or patterns that the user unticked at least 3 times after
 * clicking "Select recommended". Each suggestion offers a one-click pin (reusing D1's protection flow) and dismiss.
 * @param suggestions Active pin suggestions for this host.
 * @param busy Whether a protection or suggestion update is in flight.
 * @param onKeep Called with the protection rule to add when the user accepts the suggestion.
 * @param onDismiss Called with the suggestion id when the user dismisses it.
 */
export default function CleanupPinSuggestions({
    suggestions,
    busy,
    onKeep,
    onDismiss,
}: {
    suggestions: readonly CleanupPinSuggestion[]
    busy: boolean
    onKeep: (input: CleanupProtectionInput) => void
    onDismiss: (id: string) => void
}) {
    if (suggestions.length === 0) return null
    return (
        <div
            data-testid='cleanup-pin-suggestions'
            className='mx-3.5 grid gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-xs'
        >
            <p className='inline-flex items-center gap-1.5 font-medium text-amber-100'>
                <LuPin className='size-3.5 shrink-0' aria-hidden='true' />
                <span>Your choices</span>
            </p>
            <ul className='grid gap-1.5'>
                {suggestions.map((suggestion) => {
                    const name = suggestion.label?.trim() || protectionRuleLabel(suggestion)
                    return (
                        <li
                            key={suggestion.id}
                            data-suggestion-id={suggestion.id}
                            className='flex flex-wrap items-center justify-between gap-2 text-amber-50'
                        >
                            <span>{suggestionPromptText(suggestion)}</span>
                            <div className='flex shrink-0 items-center gap-1.5'>
                                <button
                                    type='button'
                                    disabled={busy}
                                    aria-label={`Keep ${name}`}
                                    onClick={() =>
                                        onKeep({
                                            kind: suggestion.kind,
                                            value: suggestion.value,
                                            ...(suggestion.label ? { label: suggestion.label } : {}),
                                        })
                                    }
                                    className='inline-flex h-6 items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/25 disabled:opacity-50'
                                >
                                    <LuPin className='size-3' aria-hidden='true' />
                                    <span>Keep it</span>
                                </button>
                                <button
                                    type='button'
                                    disabled={busy}
                                    aria-label={`Dismiss suggestion for ${name}`}
                                    onClick={() => onDismiss(suggestion.id)}
                                    className='inline-flex h-6 items-center gap-1 rounded-md border border-[#33353e] bg-[#1d1f25] px-2 text-[11px] text-muted-foreground transition-colors hover:bg-[#23252c] hover:text-foreground disabled:opacity-50'
                                >
                                    <LuX className='size-3' aria-hidden='true' />
                                    <span>Dismiss</span>
                                </button>
                            </div>
                        </li>
                    )
                })}
            </ul>
        </div>
    )
}
