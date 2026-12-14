import { type ReactNode } from 'react'
import { LuTriangleAlert } from 'react-icons/lu'
import { type CleanupInventoryChange } from '@fullstack-starter/shared'
import { changeNotes } from './cleanup-model'

/**
 * Tells the user that objects changed between what they saw and what is there now, one line per object, and
 * what that means for the request.
 * @param title What happened.
 * @param changes The objects that changed.
 * @param names Names of the objects by item id.
 * @param testId Identifier for the end to end tests.
 * @param action Optional control that resolves the change.
 */
export default function CleanupChanges({
    title,
    changes,
    names,
    testId,
    action,
}: {
    title: string
    changes: readonly CleanupInventoryChange[]
    names: ReadonlyMap<string, string>
    testId: string
    action?: ReactNode
}) {
    if (changes.length === 0) return null
    return (
        <div
            role='alert'
            data-testid={testId}
            className='grid gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-xs text-amber-100'
        >
            <p className='inline-flex items-center gap-1.5 font-medium'>
                <LuTriangleAlert className='size-3.5 shrink-0' aria-hidden='true' />
                <span>{title}</span>
            </p>
            <ul className='ml-5 list-disc'>
                {changeNotes(changes, names).map((note) => (
                    <li key={note}>{note}</li>
                ))}
            </ul>
            {action}
        </div>
    )
}
