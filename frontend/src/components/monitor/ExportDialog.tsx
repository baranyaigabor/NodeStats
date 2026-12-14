'use client'

import type { ReactNode } from 'react'
import { Dialog } from 'radix-ui'
import { LuDownload, LuX } from 'react-icons/lu'

export default function ExportDialog({
    title,
    description,
    disabled,
    children,
    open,
    setOpen,
    pending,
    error,
    onOpen,
    runExport,
    triggerLabel = 'Export',
    actionLabel = 'Export',
}: {
    title: string
    description: string
    disabled: boolean
    children?: ReactNode
    open: boolean
    setOpen: (open: boolean) => void
    pending: boolean
    error: string
    onOpen?: () => void
    runExport: () => Promise<void>
    triggerLabel?: string
    actionLabel?: string
}) {
    return (
        <Dialog.Root
            open={open}
            onOpenChange={(next) => {
                if (pending) return
                if (next) {
                    onOpen?.()
                }
                setOpen(next)
            }}
        >
            <Dialog.Trigger asChild>
                <button type='button' className='host-view-export' disabled={disabled}>
                    <LuDownload aria-hidden='true' />
                    {triggerLabel}
                </button>
            </Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content className='sheet'>
                    <div className='sheet-head'>
                        <span className='sheet-icon'>
                            <LuDownload aria-hidden='true' />
                        </span>
                        <Dialog.Close asChild>
                            <button type='button' className='icon-btn' disabled={pending} aria-label='Close'>
                                <LuX aria-hidden='true' />
                            </button>
                        </Dialog.Close>
                    </div>
                    <Dialog.Title>{title}</Dialog.Title>
                    <Dialog.Description className='sr-only'>{description}</Dialog.Description>
                    <div className='mt-[18px] grid gap-4'>
                        {children}
                        {error && (
                            <p role='alert' className='inline-error'>
                                {error}
                            </p>
                        )}
                        <button
                            type='button'
                            className='primary-btn'
                            disabled={pending}
                            onClick={() => void runExport()}
                        >
                            {pending ? 'Exporting…' : actionLabel}
                        </button>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
