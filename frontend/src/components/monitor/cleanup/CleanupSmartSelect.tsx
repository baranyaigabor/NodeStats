'use client'

import { useId, useState, type FormEvent } from 'react'
import { type CleanupInventoryView } from '@fullstack-starter/shared'
import type { Selection } from './cleanup-model'
import { freeUpTarget, parseTargetBytes, selectRecommended, selectSafe, type SmartSelection } from './cleanup-risk'

const BUTTON_STYLE =
    'h-7 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2.5 text-xs hover:bg-[#23252c] disabled:cursor-not-allowed disabled:opacity-50'

const INVALID_TARGET = 'Enter a size such as 10 GB.'

/**
 * The buttons that tick boxes for the user: every safe object, every recommended object, or the safest objects
 * until a target size is met. They only change the selection. Nothing runs until the user starts a dry run and
 * approves it, and medium, high and protected objects are never ticked.
 * @param view The inventory.
 * @param selection The objects ticked so far.
 * @param disabled Whether selecting is switched off.
 * @param onSelect Called with the new selection.
 */
export default function CleanupSmartSelect({
    view,
    selection,
    disabled,
    onSelect,
    onRecommendedSelected,
}: {
    view: CleanupInventoryView
    selection: Selection
    disabled: boolean
    onSelect: (selection: Selection) => void
    onRecommendedSelected?: (ids: string[]) => void
}) {
    const targetId = useId()
    const [target, setTarget] = useState('')
    const [note, setNote] = useState<{ selection: Selection; text: string } | null>(null)
    const locked = disabled || view.state !== 'available'

    function apply(result: SmartSelection) {
        onSelect(result.selection)
        setNote({ selection: result.selection, text: result.note })
    }

    function submitTarget(event: FormEvent) {
        event.preventDefault()
        const bytes = parseTargetBytes(target)
        if (bytes === null) setNote({ selection, text: INVALID_TARGET })
        else apply(freeUpTarget(view, selection, bytes))
    }

    return (
        <div className='grid gap-1.5 px-3.5 pb-2' data-testid='cleanup-smart-select'>
            <div className='flex flex-wrap items-center gap-2'>
                <button
                    type='button'
                    disabled={locked}
                    onClick={() => apply(selectSafe(view, selection))}
                    className={BUTTON_STYLE}
                >
                    Select safe
                </button>
                <button
                    type='button'
                    disabled={locked}
                    onClick={() => {
                        const result = selectRecommended(view, selection)
                        const addedIds = Object.keys(result.selection).filter((id) => !(id in selection))
                        if (addedIds.length > 0) onRecommendedSelected?.(addedIds)
                        apply(result)
                    }}
                    className={BUTTON_STYLE}
                >
                    Select recommended
                </button>
                <form onSubmit={submitTarget} className='flex items-center gap-1.5'>
                    <label htmlFor={targetId} className='text-xs text-muted-foreground'>
                        Free up a target
                    </label>
                    <input
                        id={targetId}
                        type='text'
                        inputMode='decimal'
                        autoComplete='off'
                        placeholder='10 GB'
                        value={target}
                        disabled={locked}
                        onChange={(event) => setTarget(event.target.value)}
                        className='h-7 w-24 rounded-lg border border-[#33353e] bg-[#15171c] px-2 text-xs disabled:opacity-50'
                    />
                    <button type='submit' disabled={locked || target.trim() === ''} className={BUTTON_STYLE}>
                        Select for target
                    </button>
                </form>
            </div>
            {note && note.selection === selection && note.text !== '' && (
                <p role='status' data-testid='cleanup-smart-note' className='text-xs text-muted-foreground'>
                    {note.text}
                </p>
            )}
        </div>
    )
}
