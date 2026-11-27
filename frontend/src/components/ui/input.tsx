'use client'

import * as React from 'react'

import { cn } from '@/lib/utils'

const subscribe = () => () => {}
const clientSnapshot = () => true
const serverSnapshot = () => false

function Input({ className, type, disabled, ...props }: React.ComponentProps<'input'>) {
    // Controlled values cannot accept edits until their event handlers hydrate.
    const hydrated = React.useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot)
    return (
        <input
            type={type}
            data-slot='input'
            className={cn(
                'h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-[#6e7075] disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
                className,
            )}
            {...props}
            disabled={!hydrated || disabled}
        />
    )
}

export { Input }
